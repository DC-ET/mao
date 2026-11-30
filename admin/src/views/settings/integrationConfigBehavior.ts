export const BROWSER_REPLAY_ARCHIVE_TEST_API = '/system-settings/test/browser-replay-archive'

export const BROWSER_REPLAY_ARCHIVE_FIELD_KEYS = {
  enabled: 'browserReplay.archive.enabled',
  provider: 'browserReplay.archive.provider',
  bucket: 'browserReplay.archive.bucket',
} as const

export interface IntegrationSettingRow {
  settingKey: string
  value: string | null
}

export interface IntegrationTestResponse {
  ok?: boolean
  message?: string
  cleanupWarning?: string | null
}

export interface IntegrationTestFeedback {
  type: 'success' | 'warning'
  message: string
}

/** 归档测试只覆盖当前组的 provider/bucket；凭证由后端与已存 provider 配置合并。 */
export function browserReplayArchiveTestPayload(model: Record<string, string>): Record<string, string> {
  const provider = (model[BROWSER_REPLAY_ARCHIVE_FIELD_KEYS.provider] ?? '').trim()
  return {
    ...(provider ? { provider } : {}),
    // 必须始终传 bucket：空串表示清空归档 bucket 并回落 provider bucket，省略则沿用已存归档 bucket。
    bucket: model[BROWSER_REPLAY_ARCHIVE_FIELD_KEYS.bucket] ?? '',
  }
}

/** provider 已选且有效 bucket（归档 bucket 或 provider bucket）已配置时，才允许开启归档/执行测试。 */
export function isBrowserReplayArchiveStorageReady(
  model: Record<string, string>,
  rows: IntegrationSettingRow[],
): boolean {
  const provider = (model[BROWSER_REPLAY_ARCHIVE_FIELD_KEYS.provider] ?? '').trim().toLowerCase()
  if (provider !== 'oss' && provider !== 'cos' && provider !== 'obs') return false
  const archiveBucket = (model[BROWSER_REPLAY_ARCHIVE_FIELD_KEYS.bucket] ?? '').trim()
  if (archiveBucket !== '') return true
  const providerBucket = rows.find((row) => row.settingKey === `${provider}.bucket`)?.value?.trim() ?? ''
  return providerBucket !== ''
}

/** 统一测试结果反馈；归档探针的 cleanupWarning 必须展示，而不能被连接成功覆盖。 */
export function integrationTestFeedback(data: IntegrationTestResponse | null | undefined): IntegrationTestFeedback {
  if (data?.ok) {
    const cleanupWarning = data.cleanupWarning?.trim()
    return cleanupWarning
      ? { type: 'warning', message: cleanupWarning }
      : { type: 'success', message: '连接成功' }
  }
  return { type: 'warning', message: data?.message?.trim() || '连接失败' }
}
