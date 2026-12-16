/**
 * 云端审批工具分类（技术方案 §2 固定免审清单）。
 *
 * 分类按内置实现身份 + 动作精确匹配，不靠名字前缀、工具自报只读或 Shell 文本猜测。
 * 未列入清单的工具（MCP 实际调用、浏览器 page_*、其余内置）一律必审；新增工具默认必审。
 */

/** 免审的内置文件只读工具。 */
const READONLY_FILE_TOOLS = new Set(['read_file', 'glob_search', 'grep_search']);

/** 免审的内置文件写入工具（不读脚本内容、不做写入与执行关联分析）。 */
const WRITE_FILE_TOOLS = new Set(['write_file', 'edit_file']);

/** shell 的等待/轮询类动作：无基础设施副作用，免审（轮询不重复计费）。 */
const SHELL_AWAIT_ACTIONS = new Set(['await_async', 'list', 'close']);

/** 免审的等待协调型内置工具：用户交互与子代理协调。 */
const COORDINATION_TOOLS = new Set(['ask_user_questions', 'check_subagent', 'wait_subagents']);

export type CloudApprovalCategory = 'exempt' | 'review';

/** shell 参数里与分类相关的最小集合；解析失败按 exec 保守处理。 */
export interface ShellActionArgs {
  action?: unknown;
}

/** 解析 shell 动作：缺省或空白按 exec（与 shell-session-tool.ts:166-167 口径一致）。 */
export function resolveShellAction(args: Record<string, unknown> | null | undefined): string {
  const raw = args?.action;
  if (typeof raw !== 'string') return 'exec';
  const trimmed = raw.trim();
  return trimmed === '' ? 'exec' : trimmed;
}

/**
 * 返回 'review' 的调用需要送 Jev 评分；'exempt' 直接进入原执行链。
 * shell.exec / shell.write_stdin 必审（含异步发起与交互输入）；空输入可能提交换行，
 * 不视为轮询。未知动作不在此分类——由工具自身返回参数错误，分类前不拦截。
 */
export function classifyToolCall(toolName: string, argumentsJson: string): CloudApprovalCategory {
  if (READONLY_FILE_TOOLS.has(toolName) || WRITE_FILE_TOOLS.has(toolName)) return 'exempt';
  if (COORDINATION_TOOLS.has(toolName)) return 'exempt';
  if (toolName === 'shell') {
    const args = parseJsonObject(argumentsJson);
    const action = resolveShellAction(args);
    if (SHELL_AWAIT_ACTIONS.has(action)) return 'exempt';
    // exec / write_stdin / 未知动作均必审；未知动作会在工具内得到参数错误，
    // 这里多问一次 Jev 的代价可接受（缺省或空白动作按 exec 也要审）。
    return 'review';
  }
  return 'review';
}

/** 供分类单测与提示文案使用。 */
export function shellAwaitActions(): readonly string[] {
  return [...SHELL_AWAIT_ACTIONS];
}

function parseJsonObject(text: string | null | undefined): Record<string, unknown> | null {
  if (text == null || text.trim() === '') return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}
