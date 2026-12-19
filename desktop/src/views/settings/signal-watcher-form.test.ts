import { describe, expect, it } from 'vitest'
import { buildWatcherPayload, collectHeaders, copyFormFromView, headerPairsFromView, type HeaderPair, type SignalWatcherForm } from './signal-watcher-form'

function pair(key: string, value: string, masked = false): HeaderPair {
  return { key, value, masked }
}

function form(partial: Partial<SignalWatcherForm> = {}): SignalWatcherForm {
  return {
    name: '汇率',
    agentId: 7,
    url: 'https://example.com/api/rate',
    method: 'GET',
    body: '',
    headers: [],
    intervalMinutes: 30,
    compareMode: 'HASH',
    jsonPath: '',
    promptTemplate: '值变了 {diff}',
    probeType: 'HTTP',
    scriptPath: '',
    scriptTimeoutSeconds: null,
    triggerMode: 'NEW_SESSION',
    busyMode: 'QUEUE',
    specifiedSessionId: null,
    autoPauseThreshold: null,
    ...partial
  }
}

describe('collectHeaders', () => {
  it('空键跳过，有键才下发', () => {
    expect(collectHeaders([pair('', 'x'), pair('X-Token', 'abc')])).toEqual({ 'X-Token': 'abc' })
  })

  it('一行都没填出来时返回 undefined（不下发该键，服务端保留原值）', () => {
    expect(collectHeaders([])).toBeUndefined()
    expect(collectHeaders([pair('', '')])).toBeUndefined()
  })

  it('掩码行留空：下发 SECRET_MASK 占位（服务端据此还原库内原值，不丢请求头）', () => {
    expect(collectHeaders([pair('Authorization', '', true)])).toEqual({ Authorization: '******' })
    expect(collectHeaders([pair('Authorization', 'sk-new', true)])).toEqual({ Authorization: 'sk-new' })
  })

  it('掩码行留空 + 新增其他请求头：掩码键仍在，不会因新增而被删掉', () => {
    expect(collectHeaders([pair('Authorization', '', true), pair('X-Trace', '1')]))
      .toEqual({ Authorization: '******', 'X-Trace': '1' })
  })

  it('键名按输入原样保留（trim 仅用于判空）', () => {
    expect(collectHeaders([pair('  X-A  ', ' 1 ')])).toEqual({ 'X-A': ' 1 ' })
  })
})

describe('headerPairsFromView', () => {
  it('打码值回填空值并标记 masked', () => {
    expect(headerPairsFromView({ Authorization: '******', 'X-Token': 'abc' })).toEqual([
      { key: 'Authorization', value: '', masked: true },
      { key: 'X-Token', value: 'abc', masked: false }
    ])
  })
})

describe('buildWatcherPayload', () => {
  it('新建态：请求头与请求体照常下发', () => {
    const payload = buildWatcherPayload(form({
      method: 'POST',
      body: '{"a":1}',
      headers: [pair('Authorization', 'sk-1')]
    }), false)
    expect(payload.headers).toEqual({ Authorization: 'sk-1' })
    expect(payload.body).toBe('{"a":1}')
  })

  it('编辑态只新增一个请求头：留空的掩码键也要下发占位，服务端才还原原值', () => {
    const payload = buildWatcherPayload(form({ headers: [pair('Authorization', '', true)] }), true)
    expect(payload.headers).toEqual({ Authorization: '******' })
  })

  it('编辑态未填任何请求头：不下发该键（axios 会丢掉 undefined，服务端保留原值）', () => {
    const payload = buildWatcherPayload(form({ headers: [] }), true)
    expect(payload).not.toHaveProperty('headers')
  })

  it('编辑态把行删光：下发 null 显式清空（服务端支持，否则用户无法撤掉已保存请求头）', () => {
    const payload = buildWatcherPayload(form({ headers: [] }), true, { Authorization: 'sk' })
    expect(payload.headers).toBeNull()
  })

  it('新建态无请求头：不下发该键（必填校验由服务端 normalizeInput 拦）', () => {
    const payload = buildWatcherPayload(form({ headers: [] }), false, undefined)
    expect(payload).not.toHaveProperty('headers')
  })

  it('编辑态原本就没有请求头：删空不下发 null（无实质变化）', () => {
    const payload = buildWatcherPayload(form({ headers: [] }), true, {})
    expect(payload).not.toHaveProperty('headers')
  })

  it('编辑态未改请求体：不下发 body 键（服务端按「留空不修改」保留）', () => {
    const payload = buildWatcherPayload(form({ method: 'POST', body: '' }), true)
    expect(payload).not.toHaveProperty('body')
  })

  it('编辑态改了请求体：照常下发', () => {
    const payload = buildWatcherPayload(form({ method: 'POST', body: '{"a":2}' }), true)
    expect(payload.body).toBe('{"a":2}')
  })

  it('非 POST：请求体键不出现，避免残留被服务端强制清空前还发出去', () => {
    const payload = buildWatcherPayload(form({ method: 'GET', body: '残留' }), true)
    expect(payload).not.toHaveProperty('body')
  })

  it('非 JSON_FIELD：不下发 jsonPath，由服务端置 null 清掉旧值', () => {
    const payload = buildWatcherPayload(form({ compareMode: 'HASH', jsonPath: 'data.price' }), true)
    expect(payload).not.toHaveProperty('jsonPath')
  })

  it('JSON_FIELD：trim 后下发提取路径', () => {
    const payload = buildWatcherPayload(form({ compareMode: 'JSON_FIELD', jsonPath: ' data.items.0.price ' }), true)
    expect(payload.jsonPath).toBe('data.items.0.price')
  })
})

describe('buildWatcherPayload 触发方式', () => {
  it('新建态默认下发 NEW_SESSION', () => {
    const payload = buildWatcherPayload(form(), false)
    expect(payload.triggerMode).toBe('NEW_SESSION')
  })

  it('新建态选复用：下发 REUSE_SESSION', () => {
    const payload = buildWatcherPayload(form({ triggerMode: 'REUSE_SESSION' }), false)
    expect(payload.triggerMode).toBe('REUSE_SESSION')
  })

  it('编辑态未改动：下发回显值（与原值相同即幂等，后端同值不清指针）', () => {
    const payload = buildWatcherPayload(form({ triggerMode: 'REUSE_SESSION' }), true)
    expect(payload.triggerMode).toBe('REUSE_SESSION')
  })

  it('编辑态切到新建：下发 NEW_SESSION（后端据此清复用指针）', () => {
    const payload = buildWatcherPayload(form({ triggerMode: 'NEW_SESSION' }), true)
    expect(payload.triggerMode).toBe('NEW_SESSION')
  })

  it('reuseSessionId 永不下发（指针系统维护，入参里没有这个字段）', () => {
    const payload = buildWatcherPayload(form({ triggerMode: 'REUSE_SESSION' }), true) as unknown as Record<string, unknown>
    expect(payload).not.toHaveProperty('reuseSessionId')
  })
})

describe('buildWatcherPayload 指定会话（V197）', () => {
  it('指定模式且已选择：下发 specifiedSessionId', () => {
    const payload = buildWatcherPayload(form({ triggerMode: 'SPECIFIED_SESSION', specifiedSessionId: 88 }), false)
    expect(payload.triggerMode).toBe('SPECIFIED_SESSION')
    expect(payload.specifiedSessionId).toBe(88)
  })

  it('指定模式未选择（canSubmit 应拦截）：不下发 specifiedSessionId（服务端必选校验兜底）', () => {
    const payload = buildWatcherPayload(form({ triggerMode: 'SPECIFIED_SESSION', specifiedSessionId: null }), false)
    expect(payload.triggerMode).toBe('SPECIFIED_SESSION')
    expect('specifiedSessionId' in payload).toBe(false)
  })

  it('非指定模式不下发 specifiedSessionId（服务端单侧归空，切模式自动清列）', () => {
    const payload = buildWatcherPayload(
      form({ triggerMode: 'NEW_SESSION', specifiedSessionId: 88 }),
      true
    ) as unknown as Record<string, unknown>
    expect('specifiedSessionId' in payload).toBe(false)
  })
})

describe('buildWatcherPayload 复制态（copyFrom）', () => {
  it('下发 copyFrom；其余字段照常', () => {
    const payload = buildWatcherPayload(form({ triggerMode: 'REUSE_SESSION' }), false, undefined, 42)
    expect(payload.copyFrom).toBe(42)
    expect(payload.triggerMode).toBe('REUSE_SESSION')
  })

  it('非复制态不下发 copyFrom', () => {
    const payload = buildWatcherPayload(form(), false) as unknown as Record<string, unknown>
    expect(payload).not.toHaveProperty('copyFrom')
  })

  it('复制态 POST 请求体留空：不下发 body 键（后端从源行解密继承）', () => {
    const payload = buildWatcherPayload(
      form({ method: 'POST', body: '', headers: [pair('Authorization', '', true)] }),
      false, undefined, 42
    ) as unknown as Record<string, unknown>
    expect(payload).not.toHaveProperty('body')
    // 掩码行照常下发，后端据此从源行还原真实凭据
    expect(payload.headers).toEqual({ Authorization: '******' })
  })

  it('复制态 POST 请求体填了新值：照常下发（覆盖继承）', () => {
    const payload = buildWatcherPayload(
      form({ method: 'POST', body: '{"k":"new"}', headers: [pair('Authorization', '', true)] }),
      false, undefined, 42
    )
    expect(payload.body).toBe('{"k":"new"}')
  })

  it('复制态删光请求头行：不下发 headers（= 不要请求头，不触发编辑态的显式清空）', () => {
    const payload = buildWatcherPayload(
      form({ method: 'POST', body: '{"k":1}', headers: [] }),
      false, { Authorization: 'sk-1' }, 42
    ) as unknown as Record<string, unknown>
    expect(payload).not.toHaveProperty('headers')
  })

  it('复制态 GET：不下发 body（body 只对 POST 有意义）', () => {
    const payload = buildWatcherPayload(form({ method: 'GET', body: '残留' }), false, undefined, 42) as unknown as Record<string, unknown>
    expect(payload).not.toHaveProperty('body')
  })
})

describe('脚本探针载荷（V189）', () => {
  it('SCRIPT：下发 probeType/scriptPath/scriptTimeoutSeconds，HTTP 侧字段（url/method/headers/body）不下发', () => {
    const payload = buildWatcherPayload(form({
      probeType: 'SCRIPT',
      url: 'https://example.com/should-not-send',
      headers: [pair('X-Should', 'not-send')],
      body: 'should-not-send',
      scriptPath: 'ops/sentinels/disk.sh',
      scriptTimeoutSeconds: 120,
      compareMode: 'JSON_FIELD',
      jsonPath: 'free'
    }), false)
    expect(payload.probeType).toBe('SCRIPT')
    expect(payload.scriptPath).toBe('ops/sentinels/disk.sh')
    expect(payload.scriptTimeoutSeconds).toBe(120)
    expect('url' in payload).toBe(false)
    expect('method' in payload).toBe(false)
    expect('headers' in payload).toBe(false)
    expect('body' in payload).toBe(false)
    expect(payload.compareMode).toBe('JSON_FIELD')
    expect(payload.jsonPath).toBe('free')
  })

  it('HTTP：不下发脚本侧字段（切回探针类型时服务端归空旧脚本值）', () => {
    const payload = buildWatcherPayload(form({ probeType: 'HTTP', scriptPath: 'ops/sentinels/leftover.sh' }), false)
    expect(payload.probeType).toBe('HTTP')
    expect(payload.url).toBe('https://example.com/api/rate')
    expect(payload.method).toBe('GET')
    expect('scriptPath' in payload).toBe(false)
    expect('scriptTimeoutSeconds' in payload).toBe(false)
  })

  it('canSubmit 语义由调用方保证：SCRIPT 必填 scriptPath（buildWatcherPayload 只做形状）', () => {
    // 空路径在 UI canSubmit 拦截；此处只验证 trim 后空串原样下发（后端必填校验兜底）
    const payload = buildWatcherPayload(form({ probeType: 'SCRIPT', scriptPath: '   ' }), false)
    expect(payload.probeType).toBe('SCRIPT')
    expect(payload.scriptPath).toBe('')
  })

  it('V243 autoPauseThreshold：关闭下发 null（显式关闭），开启下发 1~100 正整数', () => {
    expect(buildWatcherPayload(form({ autoPauseThreshold: null }), true).autoPauseThreshold).toBeNull()
    expect(buildWatcherPayload(form({ autoPauseThreshold: 5 }), true).autoPauseThreshold).toBe(5)
  })

  it('V244 busyMode：复用/指定模式下发所选值，NEW_SESSION 恒下发 QUEUE', () => {
    expect(buildWatcherPayload(form({ triggerMode: 'REUSE_SESSION', busyMode: 'INTERRUPT' }), true).busyMode)
      .toBe('INTERRUPT')
    expect(buildWatcherPayload(form({ triggerMode: 'SPECIFIED_SESSION', busyMode: 'INTERRUPT' }), true).busyMode)
      .toBe('INTERRUPT')
    expect(buildWatcherPayload(form({ triggerMode: 'NEW_SESSION', busyMode: 'INTERRUPT' }), true).busyMode)
      .toBe('QUEUE')
    expect(buildWatcherPayload(form({ triggerMode: 'REUSE_SESSION', busyMode: 'QUEUE' }), true).busyMode)
      .toBe('QUEUE')
  })

  it('copyFormFromView 继承自动停用阈值', () => {
    const view = {
      id: 12, name: 'w', agentId: 7, url: 'https://e.com', method: 'GET', headers: {},
      hasBody: false, bodyLength: 0, intervalMinutes: 15, compareMode: 'HASH' as const,
      jsonPath: null, promptTemplate: 'p', probeType: 'HTTP' as const, scriptPath: null,
      scriptTimeoutSeconds: null, status: 'ACTIVE' as const, triggerMode: 'NEW_SESSION' as const,
      busyMode: 'QUEUE' as const,
      reuseSessionId: null, specifiedSessionId: null, autoPauseThreshold: 9,
      lastValueHash: null, lastValueSnippet: null, lastChangeOldSnippet: null,
      lastChangeNewSnippet: null, lastCheckedAt: null, lastChangedAt: null,
      consecutiveFailures: 0, createdAt: null
    }
    expect(copyFormFromView(view).autoPauseThreshold).toBe(9)
  })

  it('copyFormFromView 回显脚本字段', () => {
    const copied = copyFormFromView({
      id: 3, name: '磁盘', agentId: 7, url: '', method: 'GET', headers: {}, hasBody: false,
      bodyLength: 0, intervalMinutes: 10, compareMode: 'JSON_FIELD', jsonPath: 'free',
      promptTemplate: 'p', probeType: 'SCRIPT', scriptPath: 'ops/sentinels/disk.sh',
      scriptTimeoutSeconds: 45, status: 'ACTIVE', triggerMode: 'NEW_SESSION',
      busyMode: 'QUEUE',
      reuseSessionId: null, specifiedSessionId: null, autoPauseThreshold: null,
      lastValueHash: null, lastValueSnippet: null,
      lastChangeOldSnippet: null, lastChangeNewSnippet: null, lastCheckedAt: null,
      lastChangedAt: null, consecutiveFailures: 0, createdAt: null
    })
    expect(copied.probeType).toBe('SCRIPT')
    expect(copied.scriptPath).toBe('ops/sentinels/disk.sh')
    expect(copied.scriptTimeoutSeconds).toBe(45)
  })
})

describe('凭据占位符值往返（2026-11-06 方案 §5.3）', () => {
  it('纯占位符值不是掩码：headerPairsFromView 原样回显（后端 D5 例外不打码）', () => {
    expect(headerPairsFromView({ Authorization: '{{MAO_TOKEN}}' })).toEqual([
      { key: 'Authorization', value: '{{MAO_TOKEN}}', masked: false }
    ])
  })

  it('纯占位符值编辑回传：collectHeaders 原样下发（不被当掩码吞掉）', () => {
    expect(collectHeaders([pair('Authorization', '{{MAO_TOKEN}}')]))
      .toEqual({ Authorization: '{{MAO_TOKEN}}' })
    const payload = buildWatcherPayload(form({ headers: [pair('Authorization', '{{MAO_TOKEN}}')] }), true)
    expect(payload.headers).toEqual({ Authorization: '{{MAO_TOKEN}}' })
  })

  it('混合值（回显为掩码行）里填入占位符：照常下发新值（插入凭据 = 显式改值）', () => {
    // Bearer {{MAO_TOKEN}} 在回显侧是打码行；用户点「插入凭据」后值非空，
    // collectHeaders 下发新值而非 SECRET_MASK 占位
    expect(collectHeaders([pair('Authorization', 'Bearer {{MAO_TOKEN}}', true)]))
      .toEqual({ Authorization: 'Bearer {{MAO_TOKEN}}' })
  })
})

describe('copyFormFromView 复制预填', () => {
  it('name 带「副本」后缀、非敏感字段原值、敏感头为掩码行、body 留空、triggerMode 随源', () => {
    const view = {
      id: 9,
      name: '汇率',
      agentId: 7,
      url: 'https://example.com/api/rate',
      method: 'POST',
      headers: { Authorization: '******', 'X-Trace': '1' },
      hasBody: true,
      bodyLength: 14,
      intervalMinutes: 30,
      compareMode: 'HASH' as const,
      jsonPath: null,
      promptTemplate: '值变了 {diff}',
      probeType: 'HTTP' as const,
      scriptPath: null,
      scriptTimeoutSeconds: null,
      status: 'ACTIVE' as const,
      triggerMode: 'REUSE_SESSION' as const,
      busyMode: 'INTERRUPT' as const,
      reuseSessionId: 42,
      specifiedSessionId: null,
      autoPauseThreshold: null,
      lastValueHash: null,
      lastValueSnippet: null,
      lastChangeOldSnippet: null,
      lastChangeNewSnippet: null,
      lastCheckedAt: null,
      lastChangedAt: null,
      consecutiveFailures: 0,
      createdAt: null
    }
    const copied = copyFormFromView(view)
    expect(copied.name).toBe('汇率 副本')
    expect(copied.agentId).toBe(7)
    expect(copied.url).toBe('https://example.com/api/rate')
    expect(copied.method).toBe('POST')
    expect(copied.intervalMinutes).toBe(30)
    expect(copied.compareMode).toBe('HASH')
    expect(copied.promptTemplate).toBe('值变了 {diff}')
    expect(copied.triggerMode).toBe('REUSE_SESSION')
    expect(copied.busyMode).toBe('INTERRUPT')
    // 敏感头是掩码行：留空即沿用源行原值；body 无明文可预填
    expect(copied.headers).toEqual([
      { key: 'Authorization', value: '', masked: true },
      { key: 'X-Trace', value: '1', masked: false }
    ])
    expect(copied.body).toBe('')
  })

  it('源哨兵 triggerMode 缺省（老数据）时回落 NEW_SESSION', () => {
    const view = {
      id: 9, name: 'w', agentId: 7, url: 'https://example.com', method: 'GET',
      headers: {}, hasBody: false, bodyLength: 0, intervalMinutes: 15,
      compareMode: 'HASH' as const, jsonPath: null, promptTemplate: 'p',
      status: 'ACTIVE' as const, lastValueHash: null, lastValueSnippet: null,
      lastChangeOldSnippet: null,
      lastChangeNewSnippet: null,
      lastCheckedAt: null,
      lastChangedAt: null, consecutiveFailures: 0, createdAt: null
    } as Parameters<typeof copyFormFromView>[0]
    expect(copyFormFromView(view).triggerMode).toBe('NEW_SESSION')
  })

  it('指定会话随源哨兵继承（用户显式选择；与复用指针的系统维护语义相反）', () => {
    const view = {
      id: 11, name: '盯发布', agentId: 7, url: 'https://example.com', method: 'GET',
      headers: {}, hasBody: false, bodyLength: 0, intervalMinutes: 15,
      compareMode: 'HASH' as const, jsonPath: null, promptTemplate: 'p',
      probeType: 'HTTP' as const, scriptPath: null, scriptTimeoutSeconds: null,
      status: 'ACTIVE' as const, triggerMode: 'SPECIFIED_SESSION' as const,
      busyMode: 'QUEUE' as const,
      reuseSessionId: null, specifiedSessionId: 88, autoPauseThreshold: null,
      lastValueHash: null, lastValueSnippet: null, lastChangeOldSnippet: null,
      lastChangeNewSnippet: null, lastCheckedAt: null, lastChangedAt: null,
      consecutiveFailures: 0, createdAt: null
    }
    const copied = copyFormFromView(view)
    expect(copied.triggerMode).toBe('SPECIFIED_SESSION')
    expect(copied.specifiedSessionId).toBe(88)
  })
})
