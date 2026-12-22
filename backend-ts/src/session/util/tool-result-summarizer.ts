
import { asRecord, parseJsonObjectSafe } from '../../common/safe-json.js';
import { clipByCodePoints } from '../../common/utf8.js';
function extractJsonString(json: string | null | undefined, field: string): string | null {
  const node = parseJsonObjectSafe(json ?? null);
  if (!node || !(field in node) || node[field] == null) {
    return null;
  }
  return String(node[field]);
}

function extractJsonInteger(json: string | null | undefined, field: string): number | null {
  const node = parseJsonObjectSafe(json ?? null);
  if (!node || !(field in node) || node[field] == null) {
    return null;
  }
  const n = Number(node[field]);
  return Number.isFinite(n) ? n : null;
}

function extractFilePath(json: string | null | undefined): string | null {
  const node = parseJsonObjectSafe(json ?? null);
  if (!node) {
    return null;
  }
  for (const key of ['path', 'file', 'filePath', 'file_path', 'target_file']) {
    const value = node[key];
    if (value != null && String(value).trim().length > 0) {
      return String(value);
    }
  }
  return null;
}

function truncateFilename(path: string | null | undefined): string {
  if (path == null) {
    return '';
  }
  const parts = path.replace(/\\/g, '/').split('/');
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

function truncate(text: string | null | undefined, max: number): string {
  if (text == null) {
    return '';
  }
  if (text.length <= max) {
    return text;
  }
  // clipByCodePoints：切点落在 emoji 代理对中间时回退，不留孤代理（落库解码变 U+FFFD）
  return `${clipByCodePoints(text, max)}...`;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.floor(bytes / 1024)}KB`;
  return `${Math.floor(bytes / (1024 * 1024))}MB`;
}

/** 将等待时长（毫秒）格式化为紧凑文案（如 500ms / 30s / 1m / 4m40s / 1h30m），与前端耗时口径对齐。 */
function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes}m${seconds}s` : `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
}

/** 统计终端输出的有效行数：去掉末尾单一换行产生的空行，与 exec 口径一致。 */
function countOutputLines(output: string): number {
  if (output.length === 0) return 0;
  const lines = output.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}

function formatUrl(url: string | null | undefined): string {
  if (url == null) return '';
  return truncate(url.replace(/^https?:\/\//, ''), 40);
}

function has(node: Record<string, unknown> | null, key: string): boolean {
  return node != null && key in node && node[key] != null;
}

/**
 * 失败态摘要：文件/搜索类工具的 error 形状是顶层字符串键（read/write/edit 的 `error`、
 * glob/grep 的 `error`），与 page 工具的 `{error:{message}}` 不同。缺了这段，路径写错、
 * 匹配歧义、正则非法这些最高频的失败会在摘要里显示成一次正常的「读取 X」「搜索内容 (0 处匹配)」，
 * 用户巡检轨迹时无法从摘要区分成功与失败，「0 处匹配」还会被误读成「确实搜过了」。
 */
function failureSuffix(node: Record<string, unknown> | null): string {
  if (!has(node, 'error')) return '';
  const error = node!.error;
  // error 顶层是字符串（file/search 等工具的失败形状）。非字符串 error（如 CLOUD mcp_call
  // 透传的 structuredContent 顶层 error 对象）没有可直接展示的原因，回落空串由调用方兜底裸 (失败)，
  // 避免输出 "[object Object]"
  if (typeof error !== 'string') return '';
  return ` (失败: ${truncate(error, 40)})`;
}

/**
 * 工具分发器/权限守卫的异常结果不是 JSON，而是 `Tool execution failed: ...` 纯文本。
 * 返回 null 表示不是这类失败；返回字符串（可能为空）表示识别到纯文本工具失败。
 */
function extractPlainToolFailure(result: string | null | undefined): string | null {
  if (result == null) return null;
  const text = result.trim();
  const prefix = 'Tool execution failed:';
  if (!text.startsWith(prefix)) return null;
  return text.slice(prefix.length).trim();
}

export function summarize(toolName: string | null | undefined, argumentsJson: string | null | undefined, result: string | null | undefined): string | null {
  if (toolName == null) {
    return null;
  }
  switch (toolName.toLowerCase()) {
    case 'shell':
      return summarizeShell(argumentsJson, result);
    case 'read_file':
      return summarizeReadFile(argumentsJson, result);
    case 'write_file':
      return summarizeWriteFile(argumentsJson, result);
    case 'edit_file':
      return summarizeEditFile(argumentsJson, result);
    case 'glob_search':
      return summarizeGlobSearch(result);
    case 'grep_search':
      return summarizeGrepSearch(result);
    case 'task_create':
      return summarizeTaskCreate(result);
    case 'task_update':
      return summarizeTaskUpdate(result);
    case 'task_list':
      return summarizeTaskList(result);
    case 'task_delete':
      return summarizeTaskDelete(result);
    case 'ask_user_questions':
      return summarizeAskUserQuestions(result);
    case 'delegate':
      return summarizeDelegate('委派子代理', result);
    case 'delegate_followup':
      return summarizeDelegate('追问子代理', result);
    case 'spawn_subagent':
      return summarizeSpawnSubagent(argumentsJson, result);
    case 'subagent_followup':
      return summarizeSubagentFollowup(result);
    case 'check_subagent':
      return summarizeCheckSubagent(argumentsJson, result);
    case 'cancel_subagent':
      return summarizeCancelSubagent(argumentsJson, result);
    case 'wait_subagents':
      return summarizeWaitSubagents(result);
    case 'web_search':
      return summarizeWebSearch(argumentsJson, result);
    case 'open_web_page':
      return summarizeOpenWebPage(argumentsJson, result);
    case 'dump_user_messages':
      return summarizeDumpUserMessages(argumentsJson, result);
    case 'generate_image':
      return summarizeGenerateImage(argumentsJson, result);
    case 'edit_image':
      return summarizeEditImage(argumentsJson, result);
    case 'text_to_speech':
      return summarizeTextToSpeech(argumentsJson, result);
    // report_issue（2026-11-27 agent-issue-report）：摘要供管理端审计轨迹用；
    // 用户侧两处消费者（WS tool_call_result.summary、飞书卡片行）已被隐藏过滤拦截，不会到用户眼前。
    case 'report_issue':
      return summarizeReportIssue(argumentsJson, result);
    case 'send_wechat_image':
      return summarizeSendWechatImage(argumentsJson, result);
    case 'send_wechat_file':
      return summarizeSendWechatFile(argumentsJson, result);
    case 'send_image':
      return summarizeSendMedia('发送图片', argumentsJson, result);
    case 'send_file':
      return summarizeSendMedia('发送文件', argumentsJson, result);
    case 'mcp_call':
      return summarizeMcpCall(argumentsJson, result);
    case 'mcp_describe':
      return summarizeMcpDescribe(argumentsJson, result);
    case 'http_call':
      return summarizeHttpCall(argumentsJson, result);
    case 'http_describe':
      return summarizeHttpDescribe(argumentsJson, result);
    case 'feishu_download_file':
    case 'feishu_send_image':
    case 'feishu_send_file':
      return summarizeFeishuTool(toolName.toLowerCase(), argumentsJson, result);
    case 'dingtalk_send_image':
    case 'dingtalk_send_file':
      return summarizeDingtalkTool(toolName.toLowerCase(), argumentsJson, result);
    case 'create_scheduled_task':
      return summarizeCreateScheduledTask(argumentsJson, result);
    case 'update_scheduled_task':
      return summarizeUpdateScheduledTask(result);
    case 'delete_scheduled_task':
      return summarizeDeleteScheduledTask(result);
    case 'list_scheduled_tasks':
      return summarizeListScheduledTasks(result);
    case 'get_scheduled_task':
      return summarizeGetScheduledTask(result);
    case 'page_inspect':
    case 'page_observe':
    case 'page_screenshot':
    case 'page_scroll':
    case 'page_focus':
    case 'page_fill':
    case 'page_select':
    case 'page_check':
    case 'page_uncheck':
    case 'page_click':
    case 'page_keyboard':
    case 'page_wait':
    case 'page_actions':
      return summarizePageTool(toolName.toLowerCase(), argumentsJson, result);
    default:
      return summarizeGeneric(toolName, result);
  }
}

const PAGE_TOOL_LABELS: Record<string, string> = {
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
};

function summarizePageTool(toolName: string, argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const label = PAGE_TOOL_LABELS[toolName] ?? '页面操作';
  const root = parseJsonObjectSafe(result ?? null);
  if (!root) return label;
  if (has(root, 'error')) {
    const error = asRecord(root.error);
    const message = error && has(error, 'message') ? String(error.message) : '';
    return message ? `${label} (失败: ${truncate(message, 40)})` : `${label} (失败)`;
  }
  const node = asRecord(root.result) ?? root;
  if (toolName === 'page_inspect' && Array.isArray(node.elements)) {
    return `${label} (${node.elements.length} 个元素)`;
  }
  if (toolName === 'page_observe' && has(node, 'elementCount')) {
    return `${label} (${Number(node.elementCount)} 个元素)`;
  }
  if (toolName === 'page_actions') {
    const steps = Array.isArray(node.steps) ? node.steps.length : 0;
    const stopped = has(node, 'stoppedAt') ? `，中断于第 ${Number(node.stoppedAt) + 1} 步` : '';
    return `${label} (${steps} 步${stopped})`;
  }
  if (toolName === 'page_screenshot') {
    const masked = node.masked === true ? '，已遮罩' : '';
    return `${label}${masked}`;
  }
  if (root.success === true) return `${label} (成功)`;
  return label;
}

function summarizeShell(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const command = extractJsonString(argumentsJson, 'command');
  const action = extractJsonString(argumentsJson, 'action');
  const cmdShort = command != null ? truncate(command, 50) : null;
  if (action === 'write_stdin') {
    const input = extractJsonString(argumentsJson, 'input');
    let label = '写入 stdin';
    if (input != null) {
      label += `: ${truncate(input, 30)}`;
    }
    const node = parseJsonObjectSafe(result ?? null);
    const failure = failureSuffix(node);
    if (failure) return `${label}${failure}`;
    if (node && has(node, 'completed') && !node.completed) {
      label += ' (未完成/超时)';
    }
    return label;
  }
  if (action === 'close') return '关闭 Shell 会话';
  if (action === 'list') return '列出 Shell 会话';
  if (action === 'await_async') {
    const label = '等待后台命令';
    const yieldTimeMs = extractJsonInteger(argumentsJson, 'yield_time_ms');
    const waitFor = extractJsonString(argumentsJson, 'wait_for');
    if (result == null) {
      const hints: string[] = [];
      if (waitFor != null && waitFor.trim() !== '') hints.push(`匹配 ${truncate(waitFor.trim(), 20)}`);
      if (yieldTimeMs != null && yieldTimeMs > 0) hints.push(`最长 ${formatDurationMs(yieldTimeMs)}`);
      return hints.length > 0 ? `${label} (${hints.join('，')})` : label;
    }
    const node = parseJsonObjectSafe(result);
    if (!node) return label;
    const failure = failureSuffix(node);
    if (failure) return `${label}${failure}`;
    const output = has(node, 'output') ? String(node.output) : '';
    const lineCount = countOutputLines(output);
    if (has(node, 'completed') && !node.completed) {
      if (has(node, 'matched')) {
        const matched = String(node.matched).trim();
        return matched
          ? `${label} (已命中「${truncate(matched, 20)}」，仍在运行)`
          : `${label} (已命中，仍在运行)`;
      }
      return lineCount > 1
        ? `${label} (仍在运行，${lineCount} 行输出)`
        : `${label} (仍在运行)`;
    }
    if (has(node, 'exit_code')) {
      const exitCode = Number(node.exit_code);
      if (exitCode !== 0) return `${label} (exit ${exitCode})`;
      return lineCount > 1
        ? `${label} (已完成，${lineCount} 行输出)`
        : `${label} (已完成)`;
    }
    if (node.completed === true) {
      return lineCount > 1
        ? `${label} (已完成，${lineCount} 行输出)`
        : `${label} (已完成)`;
    }
    return label;
  }
  const label = cmdShort != null ? `执行 ${cmdShort}` : 'Shell 命令';
  if (result == null) return label;
  const node = parseJsonObjectSafe(result);
  if (!node) return label;
  // errorJson 失败不含 async/completed/exit_code 键，error 优先于一切退出码口径；
  // completed=false 超时与 {exit_code:N≠0} 的既有显示不受影响
  const failure = failureSuffix(node);
  if (failure) return `${label}${failure}`;
  if (node.async === true) return `${label} (后台)`;
  // L-16：exec 超时未完成时 completed=false，与 write_stdin 分支口径一致，避免把超时误报为真实退出码 -1
  if (has(node, 'completed') && !node.completed) return `${label} (未完成/超时)`;
  const exitCode = has(node, 'exit_code') ? Number(node.exit_code) : -1;
  const output = has(node, 'output') ? String(node.output) : '';
  if (exitCode !== 0) return `${label} (exit ${exitCode})`;
  // 结尾换行不产生空行（与 read-file-tool 的 splitLines 同口径）：终端输出几乎总以换行结尾，
  // 直接 split('\n').length 会系统性多算 1 行（a\nb\n 显示成「3 行」）。
  const lineCount = countOutputLines(output);
  if (lineCount > 1) return `${label} (${lineCount} 行输出)`;
  return label;
}

function summarizeReadFile(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const path = extractFilePath(argumentsJson);
  const displayPath = path != null ? truncateFilename(path) : '文件';
  if (result == null) return `读取 ${displayPath}`;
  const node = parseJsonObjectSafe(result);
  if (!node) return `读取 ${displayPath}`;
  const failure = failureSuffix(node);
  if (failure) return `读取 ${displayPath}${failure}`;
  const totalLines = has(node, 'total_lines') ? Number(node.total_lines) : 0;
  if (node.media_type === 'image') {
    const width = has(node, 'width') ? Number(node.width) : 0;
    const height = has(node, 'height') ? Number(node.height) : 0;
    if (width > 0 && height > 0) return `读取 ${displayPath} (图片, ${width}×${height})`;
    return `读取 ${displayPath} (图片)`;
  }
  const offset = extractJsonInteger(argumentsJson, 'offset');
  const limit = extractJsonInteger(argumentsJson, 'limit');
  if (offset != null || limit != null) {
    const startLine = offset ?? 0;
    const readCount = limit ?? totalLines;
    let endLine = startLine + readCount;
    if (totalLines > 0 && endLine > totalLines) endLine = totalLines;
    return `读取 ${displayPath} (${startLine}~${endLine}行)`;
  }
  if (totalLines > 0) return `读取 ${displayPath} (${totalLines} 行)`;
  return `读取 ${displayPath}`;
}

function summarizeWriteFile(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const path = extractJsonString(argumentsJson, 'path');
  const displayPath = path != null ? truncateFilename(path) : '文件';
  if (result == null) return `写入 ${displayPath}`;
  const node = parseJsonObjectSafe(result);
  if (!node) return `写入 ${displayPath}`;
  const failure = failureSuffix(node);
  if (failure) return `写入 ${displayPath}${failure}`;
  const fileChange = asRecord(node.file_change) ?? {};
  const totalLines = has(fileChange, 'total_lines') ? Number(fileChange.total_lines) : 0;
  const linesAdded = has(fileChange, 'lines_added') ? Number(fileChange.lines_added) : 0;
  const linesDeleted = has(fileChange, 'lines_deleted') ? Number(fileChange.lines_deleted) : 0;
  if (fileChange.type === 'CREATED' && totalLines > 0) return `写入 ${displayPath} (${totalLines} 行)`;
  if (linesAdded > 0 || linesDeleted > 0) return `写入 ${displayPath} (+${linesAdded}行 -${linesDeleted}行)`;
  if (totalLines > 0) return `写入 ${displayPath} (${totalLines} 行)`;
  const bytesWritten = has(node, 'bytes_written') ? Number(node.bytes_written) : 0;
  if (bytesWritten > 0) return `写入 ${displayPath} (${formatFileSize(bytesWritten)})`;
  return `写入 ${displayPath}`;
}

function summarizeEditFile(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const path = extractJsonString(argumentsJson, 'path');
  const displayPath = path != null ? truncateFilename(path) : '文件';
  if (result == null) return `编辑 ${displayPath}`;
  const node = parseJsonObjectSafe(result);
  if (!node) return `编辑 ${displayPath}`;
  const failure = failureSuffix(node);
  if (failure) return `编辑 ${displayPath}${failure}`;
  const fileChange = asRecord(node.file_change) ?? {};
  const linesAdded = has(fileChange, 'lines_added') ? Number(fileChange.lines_added) : 0;
  const linesDeleted = has(fileChange, 'lines_deleted') ? Number(fileChange.lines_deleted) : 0;
  if (linesAdded > 0 || linesDeleted > 0) return `编辑 ${displayPath} (+${linesAdded}行 -${linesDeleted}行)`;
  return `编辑 ${displayPath}`;
}

function summarizeGlobSearch(result: string | null | undefined): string {
  if (result == null) return '搜索文件';
  const node = parseJsonObjectSafe(result);
  if (!node) return '搜索文件';
  const failure = failureSuffix(node);
  if (failure) return `搜索文件${failure}`;
  const count = Array.isArray(node.files) ? node.files.length : 0;
  const truncated = node.truncated === true;
  return `搜索文件 (${count} 个文件${truncated ? ', 已截断' : ''})`;
}

function summarizeGrepSearch(result: string | null | undefined): string {
  if (result == null) return '搜索内容';
  const node = parseJsonObjectSafe(result);
  if (!node) return '搜索内容';
  const failure = failureSuffix(node);
  if (failure) return `搜索内容${failure}`;
  const count = has(node, 'total_matches') ? Number(node.total_matches) : 0;
  const truncated = node.truncated === true;
  return `搜索内容 (${count} 处匹配${truncated ? ', 已截断' : ''})`;
}

function summarizeTaskCreate(result: string | null | undefined): string {
  if (result == null) return '创建任务';
  const node = parseJsonObjectSafe(result);
  if (!node) return '创建任务';
  if (has(node, 'message')) return String(node.message);
  return '创建任务';
}

function summarizeTaskUpdate(result: string | null | undefined): string {
  if (result == null) return '更新任务';
  const node = parseJsonObjectSafe(result);
  if (!node) return '更新任务';
  if (has(node, 'summary')) return String(node.summary);
  if (Array.isArray(node.todos)) return `更新任务 (${node.todos.length} 项)`;
  return '更新任务';
}

function summarizeTaskList(result: string | null | undefined): string {
  if (result == null) return '查看任务列表';
  const node = parseJsonObjectSafe(result);
  if (!node) return '查看任务列表';
  if (has(node, 'progress')) return `任务列表: ${String(node.progress)}`;
  if (Array.isArray(node.todos)) return `任务列表 (${node.todos.length} 项)`;
  return '查看任务列表';
}

function summarizeTaskDelete(result: string | null | undefined): string {
  if (result == null) return '删除任务';
  const node = parseJsonObjectSafe(result);
  if (!node) return '删除任务';
  if (has(node, 'message')) return String(node.message);
  return '删除任务';
}

function summarizeAskUserQuestions(result: string | null | undefined): string {
  if (result == null) return '向用户提问';
  const node = parseJsonObjectSafe(result);
  if (!node) return '向用户提问';
  // 仅「会话取消」（failAllForSession 打 cancelled 标记）与「等待超时」（registry 打 timed_out
  // 标记）归入超时/取消；参数非法/会话不存在/通道不支持等即时失败按 (错误) 口径（与
  // cancel_subagents 等函数一致），避免把未进入等待的失败写成超时
  if (node.cancelled === true || node.timed_out === true) return '向用户提问 (超时或取消)';
  if (has(node, 'error')) return '向用户提问 (错误)';
  if (Array.isArray(node.answers)) return `向用户提问 (${node.answers.length} 个问题已回答)`;
  return '向用户提问';
}

function summarizeWebSearch(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const query = extractJsonString(argumentsJson, 'query');
  const label = `搜索 ${query != null ? truncate(query, 30) : ''}`;
  const node = parseJsonObjectSafe(result ?? null);
  if (!node) return label;
  const failure = failureSuffix(node);
  if (failure) return `${label}${failure}`;
  const count = has(node, 'total_results') ? Number(node.total_results) : 0;
  return `${label} (${count} 条结果)`;
}

function summarizeOpenWebPage(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const url = extractJsonString(argumentsJson, 'url');
  const label = `打开网页 ${url != null ? formatUrl(url) : ''}`;
  const node = parseJsonObjectSafe(result ?? null);
  if (!node) return label;
  const failure = failureSuffix(node);
  if (failure) return `${label}${failure}`;
  const title = has(node, 'title') ? String(node.title) : '';
  const truncated = node.truncated === true;
  return `打开网页${title ? ` ${truncate(title, 30)}` : ''}${truncated ? ' (内容已截断)' : ''}`;
}

/**
 * dump_user_messages：按 files 里「成功写入」的条数摘要（失败条目不冒充成功）；
 * 全部失败时如实显示失败数。
 */
function summarizeDumpUserMessages(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const recentCount = extractJsonInteger(argumentsJson, 'recentCount');
  const fallback = `导出用户消息${recentCount != null ? ` (最近 ${recentCount} 条)` : ''}`;
  if (result == null) return fallback;
  const node = parseJsonObjectSafe(result);
  if (!node) return fallback;
  if (has(node, 'error')) return `导出用户消息 (失败: ${truncate(String(node.error), 40)})`;
  if (!Array.isArray(node.files)) return fallback;
  const entries = node.files.filter((item) => item != null && typeof item === 'object' && !Array.isArray(item)) as Record<string, unknown>[];
  const ok = entries.filter((item) => item.path != null && String(item.path).trim() !== '').length;
  const failed = entries.length - ok;
  if (entries.length === 0) return fallback;
  return `导出 ${ok} 条用户消息为文件${failed > 0 ? `（${failed} 条失败）` : ''}`;
}

function summarizeGenerateImage(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const prompt = extractJsonString(argumentsJson, 'prompt');
  const label = `生成图片${prompt != null ? `: ${truncate(prompt, 30)}` : ''}`;
  if (result == null) return label;
  const node = parseJsonObjectSafe(result);
  if (!node) return label;
  if (has(node, 'error')) {
    const suffix = failureSuffix(node);
    return suffix ? `${label}${suffix}` : `${label} (失败)`;
  }
  const count = Array.isArray(node.images) ? node.images.length : 0;
  if (count > 0) return `${label} (${count} 张)`;
  return label;
}

function summarizeEditImage(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const prompt = extractJsonString(argumentsJson, 'prompt');
  const label = `编辑图片${prompt != null ? `: ${truncate(prompt, 30)}` : ''}`;
  if (result == null) return label;
  const node = parseJsonObjectSafe(result);
  if (!node) return label;
  if (has(node, 'error')) {
    const suffix = failureSuffix(node);
    return suffix ? `${label}${suffix}` : `${label} (失败)`;
  }
  const count = Array.isArray(node.images) ? node.images.length : 0;
  if (count > 0) return `${label} (${count} 张)`;
  return label;
}

function summarizeTextToSpeech(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const text = extractJsonString(argumentsJson, 'text');
  const label = `语音合成${text != null ? `: ${truncate(text, 30)}` : ''}`;
  if (result == null) return label;
  const node = parseJsonObjectSafe(result);
  if (!node) return label;
  if (has(node, 'error')) {
    const suffix = failureSuffix(node);
    return suffix ? `${label}${suffix}` : `${label} (失败)`;
  }
  const sizeBytes = typeof node.size_bytes === 'number' && Number.isFinite(node.size_bytes) ? node.size_bytes : null;
  return sizeBytes != null ? `${label} (${formatFileSize(sizeBytes)})` : label;
}

function summarizeReportIssue(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const title = extractJsonString(argumentsJson, 'title');
  const label = `问题上报${title != null ? `: ${truncate(title, 30)}` : ''}`;
  if (result == null) return label;
  const node = parseJsonObjectSafe(result);
  if (!node) return label;
  if (has(node, 'error')) {
    const suffix = failureSuffix(node);
    return suffix ? `${label}${suffix}` : `${label} (失败)`;
  }
  // 去重命中（duplicate=true）是正常结果，不是失败：审计轨迹里区分开「新报」与「重复」。
  return node.duplicate === true ? `${label} (重复)` : label;
}

function summarizeSendWechatImage(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const image = extractJsonString(argumentsJson, 'image');
  const label = `发送微信图片${image != null ? `: ${truncateFilename(image)}` : ''}`;
  if (result == null) return label;
  const node = parseJsonObjectSafe(result);
  if (!node) return label;
  if (has(node, 'error')) {
    const suffix = failureSuffix(node);
    return suffix ? `${label}${suffix}` : `${label} (失败)`;
  }
  if (node.success === true) return `${label} (成功)`;
  return label;
}

function summarizeSendMedia(label: string, argumentsJson: string | null | undefined, result: string | null | undefined): string {
  // 统一发送工具（2026-11-18-unified-send-media §5.4）：成功 / 部分成功（带原因）/ 失败三态。
  // result 为 null = 工具仍在执行（飞书 / 钉钉进度卡），只显示名称，不能提前写「成功」。
  const argName = extractJsonString(argumentsJson, 'filename')
    || extractJsonString(argumentsJson, 'image')
    || extractJsonString(argumentsJson, 'file');
  if (result == null || result.trim() === '') {
    return argName != null && argName !== '' ? `${label}: ${truncateFilename(argName)}` : label;
  }
  const node = parseJsonObjectSafe(result);
  const name = extractJsonString(result, 'filename') || argName || '';
  if (node == null) {
    const plainFailure = extractPlainToolFailure(result);
    if (plainFailure !== null) {
      return plainFailure
        ? `${label}: ${name} (失败: ${truncate(plainFailure, 40)})`
        : `${label}: ${name} (失败)`;
    }
    // 非 JSON 且不是已知失败文本时也不能误报成功；只保留名称/参数名。
    return name ? `${label}: ${name}` : label;
  }
  const hasError = has(node, 'error');
  const failed = node?.success === false || (!has(node, 'success') && hasError);
  if (failed) {
    const reason = hasError && node != null ? String(node.error) : '';
    return reason ? `${label}: ${name} (失败: ${reason})` : `${label}: ${name} (失败)`;
  }
  if (hasError && node != null) return `${label}: ${name} (部分成功: ${String(node.error)})`;
  return `${label}: ${name} (成功)`;
}

function summarizeSendWechatFile(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const fileName = extractJsonString(argumentsJson, 'file_name');
  const file = extractJsonString(argumentsJson, 'file');
  let label: string;
  if (fileName != null && fileName.trim().length > 0) {
    label = `发送微信文件: ${truncate(fileName, 30)}`;
  } else if (file != null && file.trim().length > 0) {
    label = `发送微信文件: ${truncateFilename(file)}`;
  } else {
    label = '发送微信文件';
  }
  if (result == null) return label;
  const node = parseJsonObjectSafe(result);
  if (!node) return label;
  if (has(node, 'error')) {
    const suffix = failureSuffix(node);
    return suffix ? `${label}${suffix}` : `${label} (失败)`;
  }
  if (node.success === true) {
    const sentName = has(node, 'file_name') ? String(node.file_name) : null;
    return sentName != null && sentName.trim().length > 0
      ? `发送微信文件: ${truncate(sentName, 30)} (成功)`
      : `${label} (成功)`;
  }
  return label;
}

function summarizeCreateScheduledTask(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const name = extractJsonString(argumentsJson, 'name');
  const label = name != null ? `创建定时任务 ${truncate(name, 20)}` : '创建定时任务';
  if (result == null) return label;
  const node = parseJsonObjectSafe(result);
  if (!node) return label;
  const failure = failureSuffix(node);
  if (failure) return `${label}${failure}`;
  if (has(node, 'message')) return String(node.message);
  const resultName = has(node, 'name') ? String(node.name) : null;
  if (resultName != null) return `创建定时任务 ${truncate(resultName, 20)}`;
  return '创建定时任务';
}

function summarizeUpdateScheduledTask(result: string | null | undefined): string {
  if (result == null) return '更新定时任务';
  const node = parseJsonObjectSafe(result);
  if (!node) return '更新定时任务';
  const failure = failureSuffix(node);
  if (failure) return `更新定时任务${failure}`;
  if (has(node, 'message')) return String(node.message);
  const name = has(node, 'name') ? String(node.name) : null;
  const status = has(node, 'status') ? String(node.status) : null;
  if (name != null && status != null) {
    const statusLabel = status === 'ACTIVE' ? '启用' : status === 'PAUSED' ? '暂停' : status;
    return `更新定时任务 ${truncate(name, 20)} (${statusLabel})`;
  }
  if (name != null) return `更新定时任务 ${truncate(name, 20)}`;
  return '更新定时任务';
}

function summarizeDeleteScheduledTask(result: string | null | undefined): string {
  if (result == null) return '删除定时任务';
  const node = parseJsonObjectSafe(result);
  if (!node) return '删除定时任务';
  const failure = failureSuffix(node);
  if (failure) return `删除定时任务${failure}`;
  if (has(node, 'message')) return String(node.message);
  return '删除定时任务';
}

/** get_scheduled_task 结果形如 { task: { id, name, prompt, ... } }，摘要取任务名。 */
function summarizeGetScheduledTask(result: string | null | undefined): string {
  if (result == null) return '查询定时任务详情';
  const node = parseJsonObjectSafe(result);
  if (!node) return '查询定时任务详情';
  const failure = failureSuffix(node);
  if (failure) return `查询定时任务详情${failure}`;
  const task = asRecord(node.task);
  if (task && has(task, 'name')) return `查询定时任务详情 ${truncate(String(task.name), 20)}`;
  return '查询定时任务详情';
}

function summarizeListScheduledTasks(result: string | null | undefined): string {
  if (result == null) return '查询定时任务';
  const node = parseJsonObjectSafe(result);
  if (!node) return '查询定时任务';
  const failure = failureSuffix(node);
  if (failure) return `查询定时任务${failure}`;
  if (has(node, 'message')) return String(node.message);
  // 默认已滤掉已完结任务：把省略条数带进摘要，避免「怎么少了几个」的错觉
  const hidden = has(node, 'finished_hidden') ? Number(node.finished_hidden) : 0;
  const suffix = hidden > 0 ? `，另 ${hidden} 个已完结` : '';
  if (has(node, 'total')) return `定时任务列表 (${Number(node.total)} 个${suffix})`;
  if (Array.isArray(node.tasks)) return `定时任务列表 (${node.tasks.length} 个${suffix})`;
  return '查询定时任务';
}

function summarizeDingtalkTool(toolName: string, argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const node = parseJsonObjectSafe(result);
  const labels: Record<string, string> = {
    dingtalk_send_image: '发送钉钉图片',
    dingtalk_send_file: '发送钉钉文件',
  };
  const label = labels[toolName];
  if (has(node, 'error') || node?.success === false) {
    // success===false 且无 error 键时没有原因可给，兜底保留裸 (失败)
    const suffix = failureSuffix(node);
    return suffix ? `${label}${suffix}` : `${label} (失败)`;
  }
  const named = extractJsonString(result, 'filename');
  const argName = toolName === 'dingtalk_send_file'
    ? (extractJsonString(argumentsJson, 'filename') || extractJsonString(argumentsJson, 'file'))
    : extractJsonString(argumentsJson, 'image');
  const detail = named || (argName?.startsWith('http') ? formatUrl(argName) : truncateFilename(argName));
  const summary = detail ? `${label}: ${truncate(detail, 60)}` : label;
  if (node?.success === true) return `${summary} (成功)`;
  return summary;
}

function summarizeFeishuTool(toolName: string, argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const node = parseJsonObjectSafe(result);
  const labels: Record<string, string> = {
    feishu_download_file: '下载飞书文件',
    feishu_send_image: '发送飞书图片',
    feishu_send_file: '发送飞书文件',
  };
  const label = labels[toolName];
  if (has(node, 'error') || node?.success === false) {
    // success===false 且无 error 键时没有原因可给，兜底保留裸 (失败)
    const suffix = failureSuffix(node);
    return suffix ? `${label}${suffix}` : `${label} (失败)`;
  }

  let detail = '';
  switch (toolName) {
    case 'feishu_download_file':
      detail = truncateFilename(extractFilePath(result))
        || extractJsonString(argumentsJson, 'message_id') || '';
      break;
    case 'feishu_send_image': {
      const image = extractJsonString(argumentsJson, 'image');
      detail = image?.startsWith('http') ? formatUrl(image) : truncateFilename(image);
      break;
    }
    case 'feishu_send_file': {
      const file = extractJsonString(argumentsJson, 'file');
      detail = extractJsonString(argumentsJson, 'filename')
        || (file?.startsWith('http') ? formatUrl(file) : truncateFilename(file));
      break;
    }
  }
  const summary = detail ? `${label}: ${truncate(detail, 60)}` : label;
  if (node?.success === true) return `${summary} (成功)`;
  return summary;
}

/** mcp_call 摘要：外壳参数里取 server.tool，流式阶段参数不完整时回退通用文案。 */
function summarizeMcpCall(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const target = extractMcpTarget(argumentsJson);
  const label = target != null ? `调用 MCP 工具 ${target}` : '调用 MCP 工具';
  const node = parseJsonObjectSafe(result ?? null);
  if (node != null && has(node, 'error')) {
    const suffix = failureSuffix(node);
    return suffix ? `${label}${suffix}` : `${label} (失败)`;
  }
  return label;
}

function summarizeMcpDescribe(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const target = extractMcpTarget(argumentsJson);
  const label = target != null ? `查询 MCP 工具 ${target}` : '查询 MCP 工具';
  const node = parseJsonObjectSafe(result ?? null);
  if (node != null && has(node, 'error')) {
    const suffix = failureSuffix(node);
    return suffix ? `${label}${suffix}` : `${label} (失败)`;
  }
  return label;
}

/** 从 {server, tool} 外壳里取 `server.tool`；缺字段 / 非法 JSON 返回 null。 */
function extractMcpTarget(argumentsJson: string | null | undefined): string | null {
  const node = parseJsonObjectSafe(argumentsJson ?? null);
  if (node == null) return null;
  const server = typeof node.server === 'string' ? node.server.trim() : '';
  const tool = typeof node.tool === 'string' ? node.tool.trim() : '';
  return server !== '' && tool !== '' ? `${server}.${tool}` : null;
}

/**
 * http_call 摘要：成功「调用 <中文名>（HTTP <status>）」+ arguments 关键值；
 * 失败显示 error（0.0.308 起失败可见口径）。中文名取执行结果里的 displayName
 * （工具自有信息，非敏感），缺失时回退外壳参数里的 slug。
 */
function summarizeHttpCall(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const slug = extractJsonString(argumentsJson, 'tool');
  const node = parseJsonObjectSafe(result ?? null);
  const displayName = node != null && typeof node.displayName === 'string' && node.displayName.trim() !== ''
    ? node.displayName.trim()
    : slug;
  const label = displayName != null ? `调用 ${displayName}` : '调用自定义工具';
  if (node != null && has(node, 'error')) {
    return `${label} (失败: ${truncate(String(node.error), 40)})`;
  }
  if (node == null) return label;
  const status = has(node, 'status') ? Number(node.status) : null;
  let text = status != null ? `${label}（HTTP ${status}）` : label;
  if (node.truncated === true) text += '（响应已截断）';
  const argsPart = httpCallArgsDigest(argumentsJson);
  if (argsPart !== '') text += ` ${argsPart}`;
  return text;
}

/** arguments 关键值摘要：最多取前 2 个键值对（对齐「+ arguments 关键值」口径，防刷屏）。 */
function httpCallArgsDigest(argumentsJson: string | null | undefined): string {
  const node = parseJsonObjectSafe(argumentsJson ?? null);
  const inner = node != null ? asRecord(node.arguments) : null;
  if (inner == null) return '';
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(inner)) {
    if (value == null) continue;
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    pairs.push(`${key}=${truncate(text, 20)}`);
    if (pairs.length >= 2) break;
  }
  return pairs.join(', ');
}

/** http_describe 摘要：查询自定义工具参数定义；失败显示 error。 */
function summarizeHttpDescribe(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const slug = extractJsonString(argumentsJson, 'tool');
  const label = slug != null ? `查询 ${slug} 参数` : '查询自定义工具参数';
  const node = parseJsonObjectSafe(result ?? null);
  if (node != null && has(node, 'error')) {
    return `${label} (失败: ${truncate(String(node.error), 40)})`;
  }
  if (node != null && Array.isArray(node.params)) {
    return `${label}（${node.params.length} 个）`;
  }
  return label;
}

function summarizeGeneric(toolName: string, result: string | null | undefined): string {  if (result == null) return toolName;
  const node = parseJsonObjectSafe(result);
  if (!node) return toolName;
  if (has(node, 'error')) return `${toolName} (错误)`;
  if (node.success === true) return `${toolName} (成功)`;
  return toolName;
}

function summarizeDelegate(label: string, result: string | null | undefined): string {
  if (result == null) return label;
  const node = parseJsonObjectSafe(result);
  if (!node) return label;
  const childId = has(node, 'child_session_id') ? ` #${String(node.child_session_id)}` : '';
  if (node.cancelled === true) return `${label}${childId} (已取消)`;
  if (has(node, 'error')) return `${label}${childId} (错误)`;
  if (node.success === true) return `${label}${childId} (成功)`;
  return `${label}${childId}`;
}

function summarizeSpawnSubagent(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const agentType = extractJsonString(argumentsJson, 'agent_type');
  const customTitle = extractJsonString(argumentsJson, 'title')?.replace(/\s+/g, ' ').trim() || null;
  const titlePart = customTitle ? `「${customTitle}」` : '';
  const label = agentType ? `启动后台子代理${titlePart} (${agentType})` : `启动后台子代理${titlePart}`;
  if (result == null) return label;
  const node = parseJsonObjectSafe(result);
  if (!node) return label;
  const taskId = has(node, 'task_id') ? ` #${String(node.task_id)}` : '';
  if (has(node, 'error')) return `${label}${taskId} (错误)`;
  if (node.success === true) return `${label}${taskId} (运行中)`;
  return `${label}${taskId}`;
}

function summarizeSubagentFollowup(result: string | null | undefined): string {
  const label = '追问后台子代理';
  if (result == null) return label;
  const node = parseJsonObjectSafe(result);
  if (!node) return label;
  const taskId = has(node, 'task_id') ? ` #${String(node.task_id)}` : '';
  if (has(node, 'error')) return `${label}${taskId} (错误)`;
  if (node.success === true) return `${label}${taskId}${node.corrected === true ? ' (纠偏运行中)' : ' (运行中)'}`;
  return `${label}${taskId}`;
}

function summarizeCheckSubagent(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const taskId = extractJsonInteger(argumentsJson, 'task_id');
  if (result == null) return taskId != null ? `查看后台子代理 #${taskId}` : '查看后台子代理';
  const node = parseJsonObjectSafe(result);
  if (!node) return taskId != null ? `查看后台子代理 #${taskId}` : '查看后台子代理';
  if (has(node, 'error')) return taskId != null ? `查看后台子代理 #${taskId} (错误)` : '查看后台子代理 (错误)';
  const list = Array.isArray(node.background_subagents) ? node.background_subagents : null;
  if (list) return `后台子代理进度 (${list.length} 个任务)`;
  const status = has(node, 'status') ? String(node.status) : null;
  if (taskId != null && status) return `后台子代理 #${taskId}: ${status}`;
  return taskId != null ? `查看后台子代理 #${taskId}` : '查看后台子代理';
}

function summarizeCancelSubagent(argumentsJson: string | null | undefined, result: string | null | undefined): string {
  const taskId = extractJsonInteger(argumentsJson, 'task_id');
  const label = taskId != null ? `取消后台子代理 #${taskId}` : '取消后台子代理';
  if (result == null) return label;
  const node = parseJsonObjectSafe(result);
  if (!node) return label;
  if (has(node, 'error')) return `${label} (错误)`;
  if (node.cancelled === true || node.success === true) return `${label} (已取消)`;
  return label;
}

function summarizeWaitSubagents(result: string | null | undefined): string {
  if (result == null) return '等待后台子代理';
  const node = parseJsonObjectSafe(result);
  if (!node) return '等待后台子代理';
  if (has(node, 'error')) return '等待后台子代理 (错误)';
  const completed = has(node, 'completed') ? Number(node.completed) : (Array.isArray(node.results) ? node.results.length : 0);
  // 等满超时（timed_out 由 background-subagent-tools 返回）不得谎报「已完成」
  if (node.timed_out === true) return `等待后台子代理 (已超时，${completed} 个结果)`;
  if (node.all_completed === false) return `等待后台子代理 (已中断，${completed} 个结果)`;
  return `后台子代理已完成 (${completed} 个结果)`;
}

export const ToolResultSummarizer = { summarize };
