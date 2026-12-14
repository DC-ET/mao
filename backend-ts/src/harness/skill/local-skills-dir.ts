/**
 * LOCAL 执行端上报的技能目录校验：该值会原样进入系统提示词（反引号包裹），
 * 只接受客户端运行时约定的 `~/.../skills` 展示路径，拒绝相对路径 / 反引号 / 控制字符 / 空段。
 * 服务端只做形状校验（不判断目录是否存在——文件在用户本机）。
 */
const MAX_LEN = 255;

export function normalizeReportedLocalSkillsDir(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const dir = value.trim();
  if (dir.length < '~/skills'.length || dir.length > MAX_LEN) return null;
  if (!dir.startsWith('~/') || !dir.endsWith('/skills')) return null;
  // 反引号会破坏提示词里的代码段；控制字符与反斜杠不属于 `~/` 展示路径。
  if (/[\u0000-\u001f\u007f`\\]/.test(dir)) return null;
  const segments = dir.split('/');
  if (segments[0] !== '~') return null;
  for (const segment of segments.slice(1)) {
    if (segment === '' || segment === '.' || segment === '..') return null;
  }
  return segments[segments.length - 1] === 'skills' ? dir : null;
}
