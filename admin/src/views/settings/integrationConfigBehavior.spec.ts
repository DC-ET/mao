import { describe, expect, it } from 'vitest'
import {
  BROWSER_REPLAY_ARCHIVE_FIELD_KEYS,
  browserReplayArchiveTestPayload,
  integrationTestFeedback,
  isBrowserReplayArchiveStorageReady,
} from './integrationConfigBehavior'

const model = (provider = '', bucket = '') => ({
  [BROWSER_REPLAY_ARCHIVE_FIELD_KEYS.provider]: provider,
  [BROWSER_REPLAY_ARCHIVE_FIELD_KEYS.bucket]: bucket,
})

describe('browserReplayArchiveTestPayload', () => {
  it('始终提交 bucket，空串保留“清空并回落 provider bucket”语义', () => {
    expect(browserReplayArchiveTestPayload(model('oss', ''))).toEqual({ provider: 'oss', bucket: '' })
    expect(browserReplayArchiveTestPayload(model(' obs ', ' archive-bucket '))).toEqual({
      provider: 'obs',
      bucket: ' archive-bucket ',
    })
  })

  it('provider 未选时不提交非法空值', () => {
    expect(browserReplayArchiveTestPayload(model('', 'archive-bucket'))).toEqual({ bucket: 'archive-bucket' })
  })
})

describe('isBrowserReplayArchiveStorageReady', () => {
  it('provider 未选或非法时禁用，即使归档 bucket 已填', () => {
    expect(isBrowserReplayArchiveStorageReady(model('', 'archive-bucket'), [])).toBe(false)
    expect(isBrowserReplayArchiveStorageReady(model('local', 'archive-bucket'), [])).toBe(false)
  })

  it('归档 bucket 非空即就绪，不要求 provider bucket', () => {
    expect(isBrowserReplayArchiveStorageReady(model('oss', ' archive-bucket '), [
      { settingKey: 'oss.bucket', value: '' },
    ])).toBe(true)
  })

  it('归档 bucket 为空时回落对应 provider bucket', () => {
    for (const provider of ['oss', 'cos', 'obs']) {
      expect(isBrowserReplayArchiveStorageReady(model(provider, '   '), [
        { settingKey: `${provider}.bucket`, value: ` ${provider}-bucket ` },
      ])).toBe(true)
      expect(isBrowserReplayArchiveStorageReady(model(provider, ''), [
        { settingKey: `${provider}.bucket`, value: '   ' },
      ])).toBe(false)
    }
  })

  it('不会误用其它 provider 的 bucket', () => {
    expect(isBrowserReplayArchiveStorageReady(model('cos', ''), [
      { settingKey: 'oss.bucket', value: 'oss-bucket' },
    ])).toBe(false)
  })
})

describe('integrationTestFeedback', () => {
  it('无 cleanupWarning 时保持连接成功反馈', () => {
    expect(integrationTestFeedback({ ok: true })).toEqual({ type: 'success', message: '连接成功' })
    expect(integrationTestFeedback({ ok: true, cleanupWarning: null })).toEqual({ type: 'success', message: '连接成功' })
  })

  it('cleanupWarning 必须覆盖成功提示并展示', () => {
    expect(integrationTestFeedback({ ok: true, cleanupWarning: ' 探针对象清理失败，请手动删除 ' })).toEqual({
      type: 'warning',
      message: '探针对象清理失败，请手动删除',
    })
  })

  it('失败时优先展示后端 message，缺省回落连接失败', () => {
    expect(integrationTestFeedback({ ok: false, message: '归档前缀可匿名读取' })).toEqual({
      type: 'warning',
      message: '归档前缀可匿名读取',
    })
    expect(integrationTestFeedback({ ok: false })).toEqual({ type: 'warning', message: '连接失败' })
    expect(integrationTestFeedback(undefined)).toEqual({ type: 'warning', message: '连接失败' })
  })
})
