import { BusinessException } from '../../common/business-exception.js';
import { ErrorCode } from '../../common/error-code.js';
import path from 'node:path';
import type { PathSandbox } from './path-sandbox.js';

/**
 * 类白名单（Unicode 宽口径，2026-12-09）：仅放行 Unicode 字母 `\p{L}` / 数字 `\p{N}` / `-_`，
 * 首字符限字母或数字；路径分隔符、控制字符、格式字符（零宽/RTL/BOM）、符号、emoji、空白
 * 均不在放行类，天然被拒。u flag 下量词 `{0,63}` 按码点计数（勿用 str.length，那是 UTF-16 长度）。
 * 规则与文案与 desktop/src/utils/cloud-project.ts 的 validateProjectSlug 逐字对齐（勿单改一侧），
 * 技术方案：docs/plan/2026-11/2026-11-05-cloud-project-name-unicode-support-technical-design.md。
 */
const SLUG_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u;
/** UTF-8 字节上限：ext4/APFS 单文件名 255 字节内留余量（兜底 CJK 扩展区等 4 字节字符）。 */
const SLUG_MAX_UTF8_BYTES = 128;
const RESERVED = new Set(['projects', 'sessions']);

/** 规则文案：与 desktop/src/utils/cloud-project.ts 逐字对齐。 */
export const WORKSPACE_NAME_RULE_TEXT =
  '工作区名称仅允许中文、字母、数字、下划线和连字符，长度 1-64 个字符（按 Unicode 码点计），必须以中文、字母或数字开头';
/** 字节超限文案（与码点文案分列，口径见文案表）：与 desktop/src/utils/cloud-project.ts 逐字对齐。 */
export const WORKSPACE_NAME_TOO_LONG_TEXT = '工作区名称过长：UTF-8 编码不超过 128 字节，请缩短名称';

export const CloudWorkspaceResolver = {
  normalizeAndValidate(raw: string | null | undefined): string {
    if (raw == null || raw.trim() === '') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '工作区名称不能为空');
    }
    // trim → NFC → 校验 → 落库/建目录（归一化口径与前端一致，消除 NFD 双形态双目录）
    const slug = raw.trim().normalize('NFC');
    if (slug === '.' || slug === '..') {
      // 防御性保留：. 已不在放行类，此分支只为更友好的文案
      throw new BusinessException(ErrorCode.PARAM_INVALID, '工作区名称非法');
    }
    if (!SLUG_PATTERN.test(slug)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, WORKSPACE_NAME_RULE_TEXT);
    }
    if (new TextEncoder().encode(slug).length > SLUG_MAX_UTF8_BYTES) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, WORKSPACE_NAME_TOO_LONG_TEXT);
    }
    if (RESERVED.has(slug.toLowerCase())) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '工作区名称不能使用保留字: ' + slug);
    }
    return slug;
  },

  assertUnderUserSandbox(sandbox: PathSandbox, userId: number, workspace: string): void {
    const expectedPrefix = path.resolve(sandbox.getWorkspaceRoot(), String(userId));
    const resolved = path.resolve(workspace);
    const rel = path.relative(expectedPrefix, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '工作区路径非法');
    }
  },

  resolveProjectWorkspace(sandbox: PathSandbox, userId: number, slug: string): string {
    const p = path.join(sandbox.getWorkspaceRoot(), String(userId), 'projects', slug);
    this.assertUnderUserSandbox(sandbox, userId, p);
    return p;
  },
};
