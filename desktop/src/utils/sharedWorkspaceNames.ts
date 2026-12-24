import { computed, ref } from 'vue'

/**
 * 共享工作区默认名称（工作区行上的公共字段）。
 * 分组标签、新建态芯片和检查器都读这里，避免 SHARED:{id} 回落成「共享工作区 {id}」。
 * 会话标题不能当工作区名用，所以不从 session.title 推导。
 */
const names = ref<Record<number, string>>({})

export const sharedWorkspaceNamesVersion = computed(() => names.value)

export function rememberSharedWorkspaceName(id: number, name: string | null | undefined): void {
  const trimmed = name?.trim()
  if (!Number.isSafeInteger(id) || id <= 0 || !trimmed) return
  if (names.value[id] === trimmed) return
  names.value = { ...names.value, [id]: trimmed }
}

export function rememberSharedWorkspaceNames(rows: Array<{ id?: number | null; name?: string | null }>): void {
  for (const row of rows) {
    if (row?.id != null) rememberSharedWorkspaceName(Number(row.id), row.name)
  }
}

export function sharedWorkspaceDisplayName(id: number): string | null {
  const name = names.value[id]?.trim()
  return name || null
}

export function resetSharedWorkspaceNames(): void {
  names.value = {}
}
