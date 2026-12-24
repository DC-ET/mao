/**
 * 头像地址口径：任务面板分组头像与共享工作区头像共用同一份校验。
 * 只接受上传接口返回的站内路径，或对象存储的 http(s) 公开地址；
 * 拒绝 javascript:、data: 和路径穿越，避免字段被写成可执行地址。
 * 与 desktop/src/utils/avatar.ts 的 isStoredAvatarUrl 同一口径。
 */

/** 头像 URL 上限：对象存储公开地址可能带查询串，超长直接丢弃，避免截断后变成坏链。 */
export const AVATAR_URL_MAX_LENGTH = 2048;

export function isStoredAvatarUrl(value: string): boolean {
  if (!value || value.length > AVATAR_URL_MAX_LENGTH || /\s/.test(value)) return false;
  if (value.startsWith('/uploads/')) {
    return !value.includes('..') && !value.includes('\\');
  }
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}
