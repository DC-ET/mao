import type { SignalBusyMode, SignalCompareMode, SignalProbeType, SignalTriggerMode, SignalWatcherInput, SignalWatcherView } from '../../api'

/** 编辑对话框里的请求头行（服务端打码过的值单独标记）。 */
export interface HeaderPair {
  key: string
  value: string
  /** 编辑态下服务端已打码的敏感值：改值才算修改，留空保持原值。 */
  masked: boolean
}

/** 哨兵表单里与「是否下发该字段」相关的状态。 */
export interface SignalWatcherForm {
  name: string
  agentId: number | null
  url: string
  method: string
  body: string
  headers: HeaderPair[]
  intervalMinutes: number
  compareMode: SignalCompareMode
  jsonPath: string
  promptTemplate: string
  /** 探针类型（V189）：HTTP / SCRIPT，缺省 HTTP。 */
  probeType: SignalProbeType
  /** 脚本路径（仅 SCRIPT）：项目工作区内相对路径 `<slug>/<子路径>`。 */
  scriptPath: string
  /** 脚本超时秒数（仅 SCRIPT）；null=服务端默认 60。 */
  scriptTimeoutSeconds: number | null
  /** 触发方式：每次新建会话 / 复用自己的会话 / 指定执行会话。 */
  triggerMode: SignalTriggerMode
  /** 忙时行为（V244）：会话忙时排队或插队纠偏；仅复用/指定模式可配。 */
  busyMode: SignalBusyMode
  /** 指定执行会话 id（仅 SPECIFIED_SESSION 模式消费；null=未选择）。 */
  specifiedSessionId: number | null
  /**
   * 连续失败自动停用阈值（V243）：null=关闭（开关关），1~100=开启。
   * 表单里由「自动暂停开关 + 次数输入」组合表达。
   */
  autoPauseThreshold: number | null
}

/** 服务端打码值（与后端 SECRET_MASK 一致）。 */
export const SIGNAL_SECRET_MASK = '******'

/**
 * 连续失败自动停用阈值的默认建议值（V243）：表单开启开关时预填，
 * 范围校验（1~100）与后端 SIGNAL_AUTO_PAUSE_THRESHOLD_* 同口径。
 */
export const DEFAULT_AUTO_PAUSE_THRESHOLD = 5

/** 探针类型中文名（契约联合穷尽，漏一项编译期报错）。 */
export const PROBE_TYPE_LABELS: Record<SignalProbeType, string> = {
  HTTP: 'HTTP 接口',
  SCRIPT: 'Shell 脚本'
}

/** 触发方式中文名（契约联合穷尽，漏一项编译期报错）。 */
export const TRIGGER_MODE_LABELS: Record<SignalTriggerMode, string> = {
  NEW_SESSION: '每次新建会话',
  REUSE_SESSION: '复用会话',
  SPECIFIED_SESSION: '指定会话'
}

/** 忙时行为中文名（契约联合穷尽，漏一项编译期报错）。 */
export const BUSY_MODE_LABELS: Record<SignalBusyMode, string> = {
  QUEUE: '排队',
  INTERRUPT: '插队纠偏'
}

/**
 * 键值对 → 请求头对象：空键跳过；掩码行只有填了新值才生效。
 * 一个键都没填出来时返回 undefined——axios 序列化 JSON 时会丢掉值为 undefined 的键，
 * 服务端收到的请求体里就没有 headers 键，按「未下发」保留原值。
 *
 * 留空的掩码行必须显式下发 `SECRET_MASK` 而不是跳过：服务端
 * `restoreMaskedHeaders` 只还原「本次下发了的键」，跳过的键会被当成删除，
 * 于是「新增一个请求头」会连带把库里已保存的 Authorization 一起丢掉。
 */
export function collectHeaders(pairs: HeaderPair[]): Record<string, string> | undefined {
  const headers: Record<string, string> = {}
  for (const pair of pairs) {
    const key = pair.key.trim()
    if (key === '') continue
    if (pair.masked && pair.value.trim() === '') {
      headers[key] = SIGNAL_SECRET_MASK
      continue
    }
    headers[key] = pair.value
  }
  return Object.keys(headers).length > 0 ? headers : undefined
}

/** 回显用的请求头行：敏感值回填为空 + masked 标记，交回前端保持原值。 */
export function headerPairsFromView(headers: Record<string, string>): HeaderPair[] {
  return Object.entries(headers).map(([key, value]) => ({
    key,
    value: value === SIGNAL_SECRET_MASK ? '' : value,
    masked: value === SIGNAL_SECRET_MASK
  }))
}

/**
 * 复制态预填（D9/D10）：点「复制」即打开预填的新建对话框，不调任何写 API。
 * - name 预填「{源名} 副本」，用户在自动打开的对话框里改；
 * - 非敏感字段原样带过去；
 * - 敏感请求头回显为掩码行（留空 = 沿用源行原值，由后端从源行解密继承）；
 * - body 没有明文可预填，留空 = 沿用源体（后端 POST 继承）；
 * - triggerMode 随源哨兵；reuseSessionId 不继承（指针系统维护，副本首触自建）；
 * - specifiedSessionId 随源哨兵继承（用户显式选择，与复用指针相反；服务端保存时再校验归属）。
 */
export function copyFormFromView(watcher: SignalWatcherView): SignalWatcherForm {
  return {
    name: `${watcher.name} 副本`,
    agentId: watcher.agentId,
    url: watcher.url,
    method: watcher.method,
    body: '',
    headers: headerPairsFromView(watcher.headers),
    intervalMinutes: watcher.intervalMinutes,
    compareMode: watcher.compareMode,
    jsonPath: watcher.jsonPath ?? '',
    promptTemplate: watcher.promptTemplate,
    probeType: watcher.probeType ?? 'HTTP',
    scriptPath: watcher.scriptPath ?? '',
    scriptTimeoutSeconds: watcher.scriptTimeoutSeconds ?? null,
    triggerMode: watcher.triggerMode ?? 'NEW_SESSION',
    busyMode: watcher.busyMode ?? 'QUEUE',
    specifiedSessionId: watcher.specifiedSessionId ?? null,
    autoPauseThreshold: watcher.autoPauseThreshold ?? null
  }
}

/**
 * 组装新建 / 编辑哨兵的请求体。
 *
 * 三个敏感字段统一「省略 = 保留原值」的口径，只有真的下发时才出现在请求体里：
 * - 请求头：留空的掩码行下发 SECRET_MASK 占位（服务端还原库内原值）；
 *   行被删光时编辑态下发 null 显式清空，否则保留原值；
 * - 请求体：编辑态留空不下发，新建态或填了内容才下发；
 * - 提取路径：非 JSON_FIELD 模式不下发，由服务端置 null 清掉旧值。
 *
 * 复制态（copyFrom 非空，对话框预填自源哨兵）：POST 请求体留空时**不下发 body 键**，
 * 由后端从源行解密继承（body 没有明文可预填，空是默认态）；删光请求头行 = 不要请求头。
 *
 * @param originalHeaders 编辑态下该哨兵当前已保存的请求头（回显来源），用于判断「用户是否删光了行」
 * @param copyFrom 复制态下的源哨兵 id；新建（非复制）时传 undefined
 */
export function buildWatcherPayload(
  form: SignalWatcherForm,
  editing: boolean,
  originalHeaders?: Record<string, string>,
  copyFrom?: number
): SignalWatcherInput {
  // 复制态请求体留空 = 沿用源体：不能下发空串（后端会当「显式清空」而 POST 必填校验失败）
  const bodyInherited = copyFrom != null && form.method === 'POST' && form.body === ''
  const body = form.method !== 'POST'
    ? undefined
    : bodyInherited
      ? undefined
      : (!editing || form.body !== '') ? form.body : undefined
  const jsonPath = form.compareMode === 'JSON_FIELD' ? form.jsonPath.trim() : undefined
  // 探针类型互斥（V189）：SCRIPT 只带脚本两键、HTTP 只带 URL 族——
  // 切换探针类型时另一侧的库值必须被清掉（normalizeInput 单侧归空的双保险）。
  const isScript = form.probeType === 'SCRIPT'
  const headers = isScript ? undefined : collectHeaders(form.headers)
  // 编辑态把行全删光 = 显式清空：下发 null，而不是「不下发」让服务端保留原值，
  // 否则用户没有入口撤掉已保存的请求头。
  const clearedHeaders = editing
    && headers === undefined
    && originalHeaders != null
    && Object.keys(originalHeaders).length > 0
  return {
    name: form.name.trim(),
    agentId: form.agentId!,
    // 探针类型权威下发：编辑态回显原值未动等于不动（后端同值幂等）
    probeType: form.probeType,
    // HTTP 侧字段（SCRIPT 态不下发 url/method，服务端归空清掉旧值）
    ...(isScript ? {} : { url: form.url.trim(), method: form.method }),
    // 三个敏感字段都只用「键存在与否」表达意图：不出现 = 服务端保留原值。
    // 不能写成 `headers: undefined`——服务端按键存在性区分「显式清空」与「未下发」，
    // 依赖序列化层丢掉 undefined 太脆（BUG-H/BUG-2 同类）。
    ...(headers !== undefined ? { headers } : {}),
    ...(!isScript && clearedHeaders ? { headers: null } : {}),
    ...(!isScript && body !== undefined ? { body } : {}),
    ...(jsonPath !== undefined ? { jsonPath } : {}),
    // 脚本侧字段（HTTP 态不下发，服务端归空清掉旧值）
    ...(isScript ? { scriptPath: form.scriptPath.trim() } : {}),
    ...(isScript ? { scriptTimeoutSeconds: form.scriptTimeoutSeconds } : {}),
    intervalMinutes: form.intervalMinutes,
    compareMode: form.compareMode,
    promptTemplate: form.promptTemplate.trim(),
    // 触发方式由 radio 权威下发：编辑态回显的就是原值，未动等于不动；
    // 后端对同值幂等（复用模式同值不清指针）。
    triggerMode: form.triggerMode,
    // 忙时行为（V244）恒权威下发：NEW_SESSION 恒为 QUEUE（服务端拒绝 INTERRUPT 组合），
    // 隐藏该选项后表单残留的 INTERRUPT 也不能被提交。
    busyMode: form.triggerMode === 'NEW_SESSION' ? 'QUEUE' : form.busyMode,
    // 指定会话仅在指定模式且已选择时下发；其它模式不下发——服务端 normalizeInput 单侧归空，
    // 切走模式时自动清列，前端无需发 null。
    ...(form.triggerMode === 'SPECIFIED_SESSION' && form.specifiedSessionId != null
      ? { specifiedSessionId: form.specifiedSessionId }
      : {}),
    // 自动停用阈值（V243）：开关表达三态——关闭下发 null（显式关闭），开启下发 1~100。
    // 恒权威下发（表单 radio/开关即全量意图），后端对同值幂等。
    autoPauseThreshold: form.autoPauseThreshold,
    ...(copyFrom != null ? { copyFrom } : {})
  }
}
