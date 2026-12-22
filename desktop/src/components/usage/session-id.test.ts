// 会话 ID 校验与归一化的边界口径（筛选栏输入框与跨组件深链共用同一函数）。
import { describe, expect, it } from 'vitest'
import { isPositiveSessionId, parseSessionIdInput } from './session-id'

describe('parseSessionIdInput', () => {
  it('接受正整数，并先去掉首尾空白', () => {
    expect(parseSessionIdInput('42')).toBe(42)
    expect(parseSessionIdInput(' 42 ')).toBe(42)
    expect(parseSessionIdInput('1234567')).toBe(1234567)
  })

  it('全角数字按半角处理（中文输入法默认全角）', () => {
    expect(parseSessionIdInput('０４２')).toBe(42)
    expect(parseSessionIdInput('７')).toBe(7)
  })

  it('去掉前导零', () => {
    expect(parseSessionIdInput('042')).toBe(42)
    expect(parseSessionIdInput('0000042')).toBe(42)
  })

  it('0 / 全零 / 负数 / 小数 / 科学计数法 一律非法', () => {
    expect(parseSessionIdInput('0')).toBeNull()
    expect(parseSessionIdInput('00')).toBeNull()
    expect(parseSessionIdInput('000')).toBeNull()
    expect(parseSessionIdInput('０')).toBeNull()
    expect(parseSessionIdInput('000000000000000000000000')).toBeNull()
    expect(parseSessionIdInput('-0')).toBeNull()
    expect(parseSessionIdInput('-3')).toBeNull()
    expect(parseSessionIdInput('1.5')).toBeNull()
    expect(parseSessionIdInput('1.0')).toBeNull()
    expect(parseSessionIdInput('1e3')).toBeNull()
  })

  it('含字母 / 符号 / 中间空白 / 空串 一律非法', () => {
    expect(parseSessionIdInput('abc')).toBeNull()
    expect(parseSessionIdInput('4 2')).toBeNull()
    expect(parseSessionIdInput('+42')).toBeNull()
    expect(parseSessionIdInput('42#')).toBeNull()
    expect(parseSessionIdInput('')).toBeNull()
    expect(parseSessionIdInput('   ')).toBeNull()
  })

  it('超过安全整数范围非法（不能给后端塞会丢精度的 id）', () => {
    expect(parseSessionIdInput('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER)
    expect(parseSessionIdInput('9007199254740992')).toBeNull()
    expect(parseSessionIdInput('99999999999999999999')).toBeNull()
  })
})

describe('isPositiveSessionId', () => {
  it('只认 number 类型的正安全整数', () => {
    expect(isPositiveSessionId(1)).toBe(true)
    expect(isPositiveSessionId(42)).toBe(true)
    expect(isPositiveSessionId(Number.MAX_SAFE_INTEGER)).toBe(true)
  })

  it('字符串、0、负数、小数、NaN、Infinity、null/undefined 一律不认', () => {
    expect(isPositiveSessionId('42')).toBe(false)
    expect(isPositiveSessionId(' 42 ')).toBe(false)
    expect(isPositiveSessionId(0)).toBe(false)
    expect(isPositiveSessionId(-1)).toBe(false)
    expect(isPositiveSessionId(1.5)).toBe(false)
    expect(isPositiveSessionId(Number.NaN)).toBe(false)
    expect(isPositiveSessionId(Number.POSITIVE_INFINITY)).toBe(false)
    expect(isPositiveSessionId(null)).toBe(false)
    expect(isPositiveSessionId(undefined)).toBe(false)
    expect(isPositiveSessionId({})).toBe(false)
  })
})
