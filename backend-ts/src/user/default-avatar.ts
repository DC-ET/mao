import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 新建用户没有头像时的兜底头像。
 *
 * 视觉与桌面任务会话默认磁贴同源：姓名首字 + 按种子哈希从 7 个底色里取一个
 * （与 desktop `sidebarVisual.avatarTone` 同一套 hash 算法与色序，同一名字在多端
 * 颜色倾向一致）。这里落成静态 SVG 存到 `uploads/avatars/`，这样无需改前端各处的
 * 用户头像展示，管理后台、桌面端、共享工作区成员/会话创建人等所有走 `avatarUrl`
 * 的位置都能直接显示。
 */
export const DEFAULT_USER_AVATAR_TONES = ['blue', 'mint', 'violet', 'orange', 'cyan', 'rose', 'slate'] as const;
export type DefaultUserAvatarTone = (typeof DEFAULT_USER_AVATAR_TONES)[number];

const TONE_GRADIENTS: Record<DefaultUserAvatarTone, { from: string; to: string }> = {
  blue: { from: '#4c83ea', to: '#2f5fd0' },
  mint: { from: '#27a882', to: '#127a5c' },
  violet: { from: '#8163ea', to: '#5f42cc' },
  orange: { from: '#dc8427', to: '#b96514' },
  cyan: { from: '#2b98b5', to: '#12758f' },
  rose: { from: '#d95b80', to: '#b43a60' },
  slate: { from: '#727e90', to: '#566172' },
};

/** 与 desktop `avatarTone` 相同：同一个种子稳定落到同一底色，不用随机数，避免同名重建变色。 */
export function defaultUserAvatarTone(seed: string): DefaultUserAvatarTone {
  let hash = 0;
  const text = seed || '?';
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return DEFAULT_USER_AVATAR_TONES[hash % DEFAULT_USER_AVATAR_TONES.length];
}

/** 人名首字：中文取首字，拉丁字母转大写，空名回退 `?`（按码点取，emoji 不截半）。 */
export function defaultUserAvatarMark(name: string): string {
  const first = Array.from(name.trim())[0];
  if (!first) return '?';
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderDefaultUserAvatarSvg(name: string, seed: string): string {
  const gradient = TONE_GRADIENTS[defaultUserAvatarTone(seed)];
  const mark = escapeXml(defaultUserAvatarMark(name));
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">',
    '<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">',
    `<stop offset="0" stop-color="${gradient.from}"/><stop offset="1" stop-color="${gradient.to}"/>`,
    '</linearGradient></defs>',
    '<rect width="256" height="256" fill="url(#bg)"/>',
    '<text x="128" y="128" text-anchor="middle" dominant-baseline="central" fill="#ffffff" '
      + 'font-family="-apple-system, BlinkMacSystemFont, \'PingFang SC\', \'Microsoft YaHei\', \'Noto Sans CJK SC\', sans-serif" '
      + `font-size="116" font-weight="600">${mark}</text>`,
    '</svg>',
  ].join('');
}

/** 默认头像的确定性 URL：同一 username + displayName 始终落到同一文件（回填脚本干跑也用它预览）。 */
export function defaultUserAvatarUrl(username: string, displayName?: string | null): string {
  const name = (displayName ?? '').trim() || username.trim();
  const seed = username.trim() || name;
  const digest = createHash('sha256').update(`${seed}\0${name}`).digest('hex').slice(0, 24);
  return `/uploads/avatars/user-${digest}.svg`;
}

/** 生成默认头像 URL；写入失败只记日志返回 undefined，不阻断建号。 */
export type DefaultUserAvatarFactory = (username: string, displayName?: string | null) => string | undefined;

export function createDefaultUserAvatarFactory(uploadDir: string): DefaultUserAvatarFactory {
  return (username, displayName) => {
    try {
      const url = defaultUserAvatarUrl(username, displayName);
      const filename = url.slice('/uploads/avatars/'.length);
      const name = (displayName ?? '').trim() || username.trim();
      const seed = username.trim() || name;
      const dir = join(uploadDir, 'avatars');
      const filePath = join(dir, filename);
      if (!existsSync(filePath)) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(filePath, renderDefaultUserAvatarSvg(name, seed), 'utf8');
      }
      return url;
    } catch (error) {
      console.error('Failed to generate default user avatar', error);
      return undefined;
    }
  };
}
