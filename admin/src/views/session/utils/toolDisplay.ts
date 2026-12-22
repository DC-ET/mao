import type { ToolCall } from '../types/chat'

/** 按码点截断：裸 slice 会把 emoji 从代理对中间切开，预览渲染成 U+FFFD。 */
function clipByCodePoint(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.charCodeAt(max - 1)
  return text.slice(0, cut >= 0xd800 && cut <= 0xdbff ? max - 1 : max)
}

/** 工具内部名 → 管理后台展示名（与 desktop/src/utils/toolDisplay.ts 同口径，新增内置工具时两端同步） */
const TOOL_DISPLAY_NAMES: Record<string, string> = {
  glob_search: '搜索文件',
  grep_search: '搜索内容',
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '编辑文件',
  shell: '执行命令',
  ask_user_questions: '询问用户',
  task_create: '创建任务',
  task_update: '更新任务',
  task_list: '查询任务',
  task_delete: '删除任务',
  delegate: '委派子代理',
  delegate_followup: '追问子代理',
  spawn_subagent: '启动后台子代理',
  subagent_followup: '追问后台子代理',
  check_subagent: '查看后台子代理',
  cancel_subagent: '取消后台子代理',
  wait_subagents: '等待后台子代理',
  web_search: '网页搜索',
  open_web_page: '打开网页',
  dump_user_messages: '导出用户消息',
  generate_image: '生成图片',
  edit_image: '编辑图片',
  text_to_speech: '语音合成',
  feishu_download_file: '下载飞书文件',
  send_image: '发送图片',
  send_file: '发送文件',
  feishu_send_image: '发送飞书图片',
  feishu_send_file: '发送飞书文件',
  dingtalk_send_image: '发送钉钉图片',
  dingtalk_send_file: '发送钉钉文件',
  send_wechat_image: '发送微信图片',
  send_wechat_file: '发送微信文件',
  create_scheduled_task: '创建定时任务',
  update_scheduled_task: '更新定时任务',
  delete_scheduled_task: '删除定时任务',
  list_scheduled_tasks: '查询定时任务',
  get_scheduled_task: '查询定时任务详情',
  page_inspect: '查看页面元素',
  page_observe: '观察页面变化',
  page_screenshot: '截取页面截图',
  page_scroll: '滚动页面',
  page_focus: '聚焦页面元素',
  page_fill: '填写页面输入框',
  page_select: '选择下拉选项',
  page_check: '勾选页面控件',
  page_uncheck: '取消勾选页面控件',
  page_click: '点击页面元素',
  page_keyboard: '发送键盘输入',
  page_wait: '等待页面',
  page_actions: '执行批量页面操作',
  mcp_call: '调用 MCP 工具',
  mcp_describe: '查询 MCP 工具参数',
  http_call: '调用自定义工具',
  http_describe: '查询自定义工具参数',
}

/** 将等待时长（毫秒）格式化为紧凑文案（500ms / 30s / 1m / 4m40s / 1h30m），与桌面端及后端口径一致。 */
export function formatWaitDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes}m${seconds}s` : `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`
}

/** 缩短长 shell 会话/任务 ID（如 sh-4147-1797414159610-4c6fa301 → #4c6fa301），短 ID 原样保留。 */
export function shortShellTargetId(id: string): string {
  const trimmed = id.trim()
  if (!trimmed) return ''
  const matched = /^sh-\d+-\d+-([a-z0-9]+)$/i.exec(trimmed)
  if (matched) return `#${matched[1]}`
  if (trimmed.length <= 18) return trimmed
  const lastSegment = trimmed.split('-').pop()
  if (lastSegment && lastSegment.length >= 4 && lastSegment.length <= 12) return `#${lastSegment}`
  return `${clipByCodePoint(trimmed, 16)}...`
}

function countOutputLines(output: string): number {
  if (output.length === 0) return 0
  const lines = output.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.length
}

/** 历史消息里已落库的 shell await_async 旧摘要（「Shell 命令 ...」）按最新口径升级。 */
export function upgradeLegacyShellAwaitSummary(
  name: string,
  input?: Record<string, unknown> | null,
  result?: string,
  summary?: string,
): string | null {
  if (name !== 'shell' || input?.action !== 'await_async') return null
  if (!summary || !summary.startsWith('Shell 命令')) return null
  const label = '等待后台命令'
  if (!result) return label
  try {
    const parsed = JSON.parse(result) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return label
    const node = parsed as Record<string, unknown>
    if (typeof node.error === 'string' && node.error.trim()) {
      const err = node.error.length > 40 ? `${clipByCodePoint(node.error, 40)}...` : node.error
      return `${label} (失败: ${err})`
    }
    const output = typeof node.output === 'string' ? node.output : ''
    const lineCount = countOutputLines(output)
    if (node.completed === false) {
      if (node.matched != null) {
        const matched = String(node.matched).trim()
        const clipped = matched.length > 20 ? `${clipByCodePoint(matched, 20)}...` : matched
        return clipped
          ? `${label} (已命中「${clipped}」，仍在运行)`
          : `${label} (已命中，仍在运行)`
      }
      return lineCount > 1
        ? `${label} (仍在运行，${lineCount} 行输出)`
        : `${label} (仍在运行)`
    }
    if (typeof node.exit_code === 'number' && Number.isFinite(node.exit_code)) {
      if (node.exit_code !== 0) return `${label} (exit ${node.exit_code})`
      return lineCount > 1 ? `${label} (已完成，${lineCount} 行输出)` : `${label} (已完成)`
    }
    if (node.completed === true) {
      return lineCount > 1 ? `${label} (已完成，${lineCount} 行输出)` : `${label} (已完成)`
    }
    return label
  } catch {
    return label
  }
}

export function getToolDisplayName(name: string, input?: Record<string, unknown> | null): string {
  if (name === 'shell' && input) {
    switch (input.action) {
      case 'await_async': return '等待后台命令'
      case 'write_stdin': return '写入终端输入'
      case 'close': return '关闭 Shell 会话'
      case 'list': return '列出 Shell 会话'
    }
  }
  const mapped = TOOL_DISPLAY_NAMES[name]
  if (mapped) return mapped
  // 全量模式 / 历史消息里的工具名是 mcp__server__tool：展示层还原为 server.tool
  if (name.startsWith('mcp__')) {
    const rest = name.slice('mcp__'.length)
    const sep = rest.indexOf('__')
    if (sep > 0 && sep + 2 < rest.length) return `${rest.slice(0, sep)}.${rest.slice(sep + 2)}`
  }
  return name
}

export function getToolInputPreview(name: string, input?: Record<string, unknown> | null): string {
  if (!input) return ''
  switch (name) {
    case 'shell': {
      if (input.action === 'await_async') {
        const parts: string[] = []
        const waitFor = typeof input.wait_for === 'string' ? input.wait_for.trim() : ''
        if (waitFor) {
          parts.push(`匹配「${waitFor.length > 24 ? `${clipByCodePoint(waitFor, 24)}...` : waitFor}」`)
        }
        const yieldMs = typeof input.yield_time_ms === 'number' ? input.yield_time_ms : Number(input.yield_time_ms)
        if (Number.isFinite(yieldMs) && yieldMs > 0) {
          parts.push(`最长 ${formatWaitDurationMs(yieldMs)}`)
        }
        if (parts.length === 0) {
          const sessionId = typeof input.session_id === 'string' ? input.session_id.trim() : ''
          const taskId = typeof input.task_id === 'string' ? input.task_id.trim() : ''
          if (sessionId) parts.push(`会话 ${shortShellTargetId(sessionId)}`)
          else if (taskId) parts.push(`任务 ${shortShellTargetId(taskId)}`)
        }
        return parts.join(' · ')
      }
      if (input.action === 'write_stdin' && typeof input.input === 'string') {
        const text = input.input
        return text.length > 60 ? clipByCodePoint(text, 60) + '...' : text
      }
      if (input.action === 'close') {
        const sessionId = typeof input.session_id === 'string' ? input.session_id.trim() : ''
        return sessionId ? `会话 ${shortShellTargetId(sessionId)}` : ''
      }
      if (input.action === 'list') return ''
      const cmd = input.command
      if (typeof cmd === 'string') {
        return clipByCodePoint(cmd, 60) + (cmd.length > 60 ? '...' : '')
      }
      return ''
    }
    case 'mcp_call':
    case 'mcp_describe': {
      // 流式事件下发的仍是原始工具名 mcp_call，还原在展示层完成：
      // 从外壳 {server, tool, arguments} 取 server.tool，避免卡片显示裸 JSON。
      const server = typeof input.server === 'string' ? input.server : ''
      const tool = typeof input.tool === 'string' ? input.tool : ''
      return server && tool ? `${server}.${tool}` : ''
    }
    case 'http_call':
    case 'http_describe': {
      // 同 mcp 还原思路：外壳 {tool, arguments} 取内层 slug，调用再拼参数摘要
      const tool = typeof input.tool === 'string' ? input.tool : ''
      if (name === 'http_describe') return tool
      const inner = input.arguments
      if (!tool) return ''
      if (inner == null) return tool
      if (typeof inner !== 'object' || Array.isArray(inner)) return tool
      const keys = Object.keys(inner as Record<string, unknown>)
      if (keys.length === 0) return tool
      const summary = keys
        .slice(0, 3)
        .map((key) => {
          const value = (inner as Record<string, unknown>)[key]
          const text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
          return `${key}=${text.length > 20 ? `${clipByCodePoint(text, 20)}...` : text}`
        })
        .join(', ')
      return `${tool}(${summary}${keys.length > 3 ? ', ...' : ''})`
    }
    case 'generate_image':
    case 'edit_image': {
      const prompt = input.prompt
      if (typeof prompt === 'string' && prompt) return prompt.length > 60 ? clipByCodePoint(prompt, 60) + '...' : prompt
      const images = input.image_paths ?? input.image
      if (typeof images === 'string') return images
      if (Array.isArray(images) && typeof images[0] === 'string') return images[0]
      return ''
    }
    case 'text_to_speech': {
      const text = input.text
      if (typeof text !== 'string' || text === '') return ''
      return text.length > 60 ? clipByCodePoint(text, 60) + '...' : text
    }
    case 'feishu_download_file':
      return typeof input.message_id === 'string' ? input.message_id : ''
    case 'send_image':
    case 'feishu_send_image':
      return typeof input.image === 'string' ? input.image : ''
    case 'send_file':
    case 'feishu_send_file':
    case 'dingtalk_send_file':
      if (typeof input.filename === 'string' && input.filename.trim()) return input.filename
      return typeof input.file === 'string' ? input.file : ''
    case 'dingtalk_send_image':
      return typeof input.image === 'string' ? input.image : ''
    case 'page_inspect':
      // 后端 PageInspectTool 入参只有 includeHidden（boolean，默认 false）
      return typeof input.includeHidden === 'boolean'
        ? (input.includeHidden ? '包含隐藏元素' : '仅可见元素')
        : ''
    case 'page_observe':
      // 后端 PageObserveTool 入参只有 snapshotId（string，可选）
      return typeof input.snapshotId === 'string' ? input.snapshotId : ''
    case 'page_screenshot':
      // 后端 PageScreenshotTool 入参 maskSensitive/reason：展示给用户看的是 reason
      return typeof input.reason === 'string' ? input.reason : ''
    case 'list_scheduled_tasks':
      // 后端默认只列未完结任务；只有显式看历史时才展示这一入参（与 desktop 同口径）
      return input.include_finished === true ? '含已完结' : ''
    case 'get_scheduled_task': {
      const taskId = input.task_id
      return typeof taskId === 'number' && Number.isInteger(taskId) && taskId > 0 ? `任务 #${taskId}` : ''
    }
    case 'page_actions': {
      const actions = Array.isArray(input.actions) ? input.actions : []
      return `${actions.length} 个动作`
    }
    case 'page_fill':
      return typeof input.value === 'string' ? `值: ${clipByCodePoint(input.value, 40)}` : ''
    case 'page_select':
      return typeof input.value === 'string' ? `选项: ${input.value}` : ''
    case 'page_keyboard':
      return typeof input.key === 'string' ? `按键: ${input.key}` : ''
    case 'page_scroll':
      return typeof input.to === 'string' ? `滚动到 ${input.to}` : ''
    case 'page_wait':
      return typeof input.ms === 'number' ? `等待 ${input.ms}ms` : ''
    case 'dump_user_messages': {
      const raw = input.recentCount
      const count = typeof raw === 'number' ? raw : Number(raw)
      return Number.isFinite(count) && count > 0 ? `最近 ${count} 条` : ''
    }
    case 'page_click':
    case 'page_focus':
    case 'page_check':
    case 'page_uncheck':
      return typeof input.elementId === 'string' ? `元素: ${input.elementId}` : ''
  }
  const cmd = input.command
  if (typeof cmd === 'string') {
    return clipByCodePoint(cmd, 60) + (cmd.length > 60 ? '...' : '')
  }
  const pattern = input.pattern
  if (typeof pattern === 'string') {
    const searchPath = input.path
    const suffix = (typeof searchPath === 'string' && searchPath) ? ` in ${searchPath}` : ''
    const text = `${pattern}${suffix}`
    return text.length > 60 ? clipByCodePoint(text, 60) + '...' : text
  }
  const path = input.path ?? input.file_path
  if (typeof path === 'string') return path
  const query = input.query
  if (typeof query === 'string') return query
  // open_web_page 等以 url 为必填入参的工具（后端 open-web-page-tool.ts schema：{ url }）
  const url = input.url
  if (typeof url === 'string') return url
  // delegate / spawn_subagent 工具：优先展示自定义标题，其次 agent_type + task 摘要。
  // 否则 inputPreview 恒为空，卡片在子代理执行期间一直显示"参数加载中..."
  const agentType = input.agent_type
  const task = input.task
  if (typeof agentType === 'string' || typeof task === 'string') {
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    const prefix = typeof agentType === 'string' && agentType ? `${agentType}: ` : ''
    const body = title || (typeof task === 'string' ? task : '')
    const text = prefix + body
    return text.length > 60 ? clipByCodePoint(text, 60) + '...' : text
  }
  return ''
}

/** 卡片单行摘要：后端 summary（含结果摘要）优先，否则用中文工具名 + 参数预览 */
export function toolCallLabel(toolCall: Pick<ToolCall, 'name' | 'summary' | 'input' | 'result'>): string {
  const upgraded = upgradeLegacyShellAwaitSummary(toolCall.name, toolCall.input, toolCall.result, toolCall.summary)
  if (upgraded) return upgraded
  if (toolCall.summary) return toolCall.summary
  const preview = getToolInputPreview(toolCall.name, toolCall.input)
  const displayName = getToolDisplayName(toolCall.name, toolCall.input)
  return preview ? `${displayName} · ${preview}` : displayName
}
