import { computed, ref } from 'vue'

/**
 * 共享工作区自定义头像（归工作区所有，全部成员共用一份）。
 * 与 sharedWorkspaceNames 同范式：模块级表，列表接口与 WS 事件写入，
 * 任务栏 / 工作区选择器 / 成员抽屉读取；登出换号时整体清空。
 */
const avatars = ref<Record<number, string | null>>({})

export const sharedWorkspaceAvatarsVersion = computed(() => avatars.value)

export function rememberSharedWorkspaceAvatar(id: number, avatarUrl: string | null | undefined): void {
  if (!Number.isSafeInteger(id) || id <= 0) return
  const trimmed = avatarUrl?.trim() || null
  if ((avatars.value[id] ?? null) === trimmed) return
  avatars.value = { ...avatars.value, [id]: trimmed }
}

export function rememberSharedWorkspaceAvatars(rows: Array<{ id?: number | null; avatarUrl?: string | null }>): void {
  for (const row of rows) {
    if (row?.id != null) rememberSharedWorkspaceAvatar(Number(row.id), row.avatarUrl)
  }
}

/** 未设置返回 null，调用方回落默认头像。 */
export function sharedWorkspaceAvatarUrl(id: number): string | null {
  return avatars.value[id]?.trim() || null
}

export function resetSharedWorkspaceAvatars(): void {
  avatars.value = {}
}
