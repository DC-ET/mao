export interface ShellDenyMatch {
  id: string;
  reason: string;
}

const PATTERNS: Array<{ id: string; re: RegExp; reason: string }> = [
  {
    id: 'pkill-node',
    re: /\bpkill\b[^\n;|&]*\bnode\b/i,
    reason: '禁止 pkill 终止 Node 进程（会影响 Mao 后端）',
  },
  {
    id: 'killall',
    re: /\bkillall\b/,
    reason: '禁止 killall',
  },
  {
    // 自重启死循环防呆（技术方案 2026-12-19）：恢复续跑后 Agent 依任务目标重发重启命令，
    // 命中下一次重启窗口即成跨重启死循环。硬拦截 shell 内的 Mao 后端自重启入口。
    id: 'self-restart',
    re: /\b(restart[-_]?(backend|all|mao|desktop|admin)[-_]?\.?sh|backend-ts\/restart\.sh|systemctl\s+(restart|stop)\s+\S*(mao|backend))\b/i,
    reason: '禁止 shell 内重启/停止 Mao 后端（会导致执行中断与恢复循环）；请通过部署流程操作',
  },
];

/** CLOUD shell 命令硬拦截：仅覆盖会误杀 Mao 后端的常见模式。 */
export function matchShellDenyList(text: string | undefined | null): ShellDenyMatch | null {
  if (!text) return null;
  const sample = text.length > 20000 ? text.slice(0, 20000) : text;
  for (const pattern of PATTERNS) {
    if (pattern.re.test(sample)) {
      return { id: pattern.id, reason: pattern.reason };
    }
  }
  return null;
}
