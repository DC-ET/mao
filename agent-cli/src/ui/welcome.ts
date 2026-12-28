import type { MessageVO, SessionVO } from '../rest/types';
import { formatRelativeTime } from './relative-time';

export function formatSessionBanner(
  session: SessionVO,
  opts: { resumed?: boolean; now?: number } = {},
): string {
  // 延迟创建的新会话（第一条消息前）没有 id：显示「新会话」占位，不误导成已落库会话。
  const id = session.id != null ? `#${session.id}` : '新会话';
  const agent = session.agentName || session.agentId || 'Agent';
  const model = session.modelName || session.modelId || 'model';
  const mode = session.executionMode || 'CLOUD';
  const ws = session.executionMode === 'LOCAL' && session.workspace ? ` · ${session.workspace}` : '';
  const head = `mao-agent  ${id} · ${agent} · ${model} · ${mode}${ws}`;
  if (opts.resumed) {
    const ago = formatRelativeTime(session.updatedAt, opts.now);
    const when = ago ? ` · 上次更新 ${ago}` : '';
    return `恢复 ${id} · ${agent}${when}`;
  }
  return head;
}

export function formatWelcomeHints(): string {
  return '输入消息开始 · /help  /session  /model · Ctrl+C 取消';
}

export function formatHistorySummary(messages: MessageVO[], full: boolean): string[] {
  const lines: string[] = [];
  for (const m of messages) {
    // 待答问题缺失事务①行时后端会补 `pending-ask-*` 伪消息，不进入历史摘要。
    if (String(m.id ?? '').startsWith('pending-ask-')) continue;
    const role = (m.role ?? '').toLowerCase();
    if (role === 'tool') continue;
    const content = (m.content ?? '').replace(/\s+/g, ' ').trim();
    const counts = toolCounts(m.toolCalls);
    // 空 ASSISTANT 行（既无文本也无工具调用）不渲染占位行。
    if (role === 'assistant' && !content && !counts) continue;
    if (full) {
      const mark = role === 'user' ? '❯' : '⏺';
      lines.push(`${mark} ${m.content ?? ''}`);
      continue;
    }
    const first = content.split('\n')[0]?.slice(0, 72) ?? '';
    const tools = counts ? `  · ${counts}` : '';
    if (role === 'user') lines.push(`❯ ${first}`);
    else lines.push(`⏺ ${first}${tools}`);
  }
  return lines;
}

function toolCounts(toolCalls: unknown): string {
  let value = toolCalls;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return '';
    }
  }
  if (!Array.isArray(value) || value.length === 0) return '';
  const map = new Map<string, number>();
  for (const raw of value) {
    if (raw == null || typeof raw !== 'object') continue;
    const t = raw as { name?: string; toolName?: string; function?: { name?: string } };
    const name = t.name || t.toolName || t.function?.name;
    if (!name) continue;
    map.set(name, (map.get(name) ?? 0) + 1);
  }
  return [...map.entries()].map(([name, n]) => (n > 1 ? `${name}×${n}` : name)).join(', ');
}
