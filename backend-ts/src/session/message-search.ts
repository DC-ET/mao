import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';

export const SEARCH_KEYWORD_MAX_LENGTH = 100;
export const USER_SEARCH_DAYS = 90;
export const USER_SEARCH_SESSION_LIMIT = 100;
export const USER_SEARCH_RESULT_LIMIT = 20;
export const USER_SEARCH_HITS_PER_SESSION = 2;
export const USER_SEARCH_CONTENT_PREFIX_CHARS = 8192;
export const USER_SEARCH_SQL_TIMEOUT_MS = 1500;
export const ADMIN_SEARCH_SQL_TIMEOUT_MS = 3000;
export const SNIPPET_CONTEXT_CHARS = 80;
export const SNIPPET_MAX_LENGTH = 200;

export interface UserSearchParams {
  agentId: number | null;
  sessionType: 'NORMAL' | 'SIDE_TASK' | null;
  /** Asia/Shanghai 日历日，起止日均包含。 */
  dateFrom: string;
  dateTo: string;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function escapeLike(keyword: string): string {
  return keyword.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/** 会话检索可命中的消息角色：CONVERSATION 只含对话双方，不受工具输出刷屏影响。 */
export const CONVERSATION_MESSAGE_ROLES = ['USER', 'ASSISTANT'] as const;

export type MessageSearchScope = 'CONVERSATION' | 'ALL';

/** 空值按 CONVERSATION（默认口径）；非法值直接报错，避免静默放宽到全部消息。 */
export function normalizeMessageScope(raw: string | null | undefined): MessageSearchScope {
  const value = raw?.trim().toUpperCase();
  if (value == null || value === '') return 'CONVERSATION';
  if (value === 'CONVERSATION' || value === 'ALL') return value;
  throw new BusinessException(ErrorCode.PARAM_INVALID, '搜索范围不合法');
}

/** 角色过滤 SQL 片段（含前导空格）：ALL 返回空串，即不限制角色。 */
export function messageRoleClause(scope: MessageSearchScope, alias = 'm'): string {
  if (scope === 'ALL') return '';
  const roles = CONVERSATION_MESSAGE_ROLES.map((role) => `'${role}'`).join(', ');
  return ` AND ${alias}.role IN (${roles})`;
}

function parseCalendarDate(value: string): string | null {
  const match = DATE_RE.exec(value.trim());
  if (match == null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

export function nextCalendarDayStart(ymd: string): string {
  const [year, month, day] = ymd.split('-').map(Number);
  const utc = new Date(Date.UTC(year!, month! - 1, day! + 1));
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${utc.getUTCFullYear()}-${mm}-${dd} 00:00:00`;
}

/** 自然日闭区间天数；只用于已校验的 YYYY-MM-DD。 */
export function calendarDaysInclusive(from: string, to: string): number {
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  return Math.round((toMs - fromMs) / 86_400_000) + 1;
}

export function normalizeUserSearchParams(input: {
  agentId?: number | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  sessionType?: string | null;
}): UserSearchParams {
  if (input.agentId != null && (!Number.isInteger(input.agentId) || input.agentId <= 0)) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, 'Agent 不合法');
  }
  let sessionType: 'NORMAL' | 'SIDE_TASK' | null = null;
  if (input.sessionType != null && input.sessionType !== '') {
    if (input.sessionType !== 'NORMAL' && input.sessionType !== 'SIDE_TASK') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '会话类型不合法');
    }
    sessionType = input.sessionType;
  }
  const rawFrom = input.dateFrom?.trim() ?? '';
  const rawTo = input.dateTo?.trim() ?? '';
  if (rawFrom === '' || rawTo === '') {
    throw new BusinessException(ErrorCode.PARAM_MISSING, `请选择时间范围（最多 ${USER_SEARCH_DAYS} 个自然日）`);
  }
  const dateFrom = parseCalendarDate(rawFrom);
  const dateTo = parseCalendarDate(rawTo);
  if (dateFrom == null || dateTo == null) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '日期不合法');
  }
  if (dateFrom > dateTo) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '开始日期不能晚于结束日期');
  }
  if (calendarDaysInclusive(dateFrom, dateTo) > USER_SEARCH_DAYS) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, `时间范围不能超过 ${USER_SEARCH_DAYS} 个自然日`);
  }
  return { agentId: input.agentId ?? null, sessionType, dateFrom, dateTo };
}

/**
 * 管理端会话列表的「活跃时间」窗口（技术方案 2026-11-06「会话列表关键词搜索超时」）。
 *
 * 背景：关键词匹配此前是**全局**消息检索（`id IN (SELECT ... MATCH ...)` / 全表 LIKE），
 * 会话上的任何过滤都传不进消息子查询；message 表 68 万行、正文 1.5GB 时单次 70~80s，
 * 必然触发前端 30s 超时。现在改为「先按活跃时间筛会话，再在这些会话的窗口内消息里匹配」，
 * 扫描面随窗口收敛。
 *
 * 口径：`last_activity_at` 与消息 `created_at` 都在窗口内，按 Asia/Shanghai 日历日切分，
 * 与 message-search 既有 dateFrom/dateTo 一致（含起始日 00:00:00，结束日次日 00:00:00 开区间）。
 */
export const ACTIVITY_RANGE_ALL = 'ALL';
export const ACTIVITY_RANGE_DEFAULT = '7D';
export const ACTIVITY_RANGE_PRESET_DAYS: Readonly<Record<string, number>> = {
  '1D': 1,
  '3D': 3,
  '7D': 7,
  '30D': 30,
  '90D': 90
};

export interface ActivityWindow {
  /** 起始（含），'YYYY-MM-DD HH:MM:SS'；null = 不设下界 */
  from: string | null;
  /** 上界（不含）；null = 不设上界 */
  toExclusive: string | null;
}

/** 上海时区当天 YYYY-MM-DD（默认时间窗口径，不随宿主机时区漂移）。 */
export function shanghaiYmd(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** 日历日加减（纯日历运算，不做时区换算）。 */
export function shiftCalendarDay(ymd: string, days: number): string {
  const [year, month, day] = ymd.split('-').map(Number);
  const utc = new Date(Date.UTC(year!, month! - 1, day! + days));
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${utc.getUTCFullYear()}-${mm}-${dd}`;
}

/**
 * 解析「活跃时间」窗口：
 * - `range=ALL` → null（不限时间，管理端显式放宽，慢查询由调用方自行承担）；
 * - 传了 dateFrom/dateTo → 用显式区间（可单边）；
 * - 传了 range 预设（1D/3D/7D/30D/90D）→ 最近 N 天（含今天）；
 * - 都没传 → 默认最近 7 天，避免任何客户端直连 API 打到全表消息扫描。
 */
export function resolveActivityWindow(input: {
  range?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  now?: Date;
}): ActivityWindow | null {
  const rawRange = input.range?.trim().toUpperCase() ?? '';
  const rawFrom = input.dateFrom?.trim() ?? '';
  const rawTo = input.dateTo?.trim() ?? '';
  let presetDays: number | null = null;
  if (rawRange !== '') {
    if (rawRange === ACTIVITY_RANGE_ALL) return null;
    presetDays = ACTIVITY_RANGE_PRESET_DAYS[rawRange] ?? null;
    if (presetDays == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '时间范围不合法');
    }
  }
  if (rawFrom !== '' || rawTo !== '') {
    const fromDay = rawFrom === '' ? null : parseCalendarDate(rawFrom);
    const toDay = rawTo === '' ? null : parseCalendarDate(rawTo);
    if ((rawFrom !== '' && fromDay == null) || (rawTo !== '' && toDay == null)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '日期不合法');
    }
    if (fromDay != null && toDay != null && fromDay > toDay) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '开始日期不能晚于结束日期');
    }
    return {
      from: fromDay == null ? null : `${fromDay} 00:00:00`,
      toExclusive: toDay == null ? null : nextCalendarDayStart(toDay),
    };
  }
  const days = presetDays ?? ACTIVITY_RANGE_PRESET_DAYS[ACTIVITY_RANGE_DEFAULT]!;
  const today = shanghaiYmd(input.now ?? new Date());
  return {
    from: `${shiftCalendarDay(today, -(days - 1))} 00:00:00`,
    toExclusive: nextCalendarDayStart(today),
  };
}

/** 用户会话搜索窗口：任意历史区间，但必须显式且不超过 USER_SEARCH_DAYS 个自然日。 */
export function resolveUserSearchWindow(dateFrom: string, dateTo: string): ActivityWindow {
  return {
    from: `${dateFrom} 00:00:00`,
    toExclusive: nextCalendarDayStart(dateTo),
  };
}

/**
 * 管理端关键词正文搜索窗口：允许任意历史，但必须是有完整边界且不超过 USER_SEARCH_DAYS 天的显式区间。
 * 非关键词列表仍可使用 ALL/90D；关键词不能借列表筛选绕过正文扫描预算。
 */
export function validateKeywordSearchWindow(requested: ActivityWindow | null): ActivityWindow {
  if (requested?.from == null || requested.toExclusive == null) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, `关键词搜索请选择不超过 ${USER_SEARCH_DAYS} 天的时间范围`);
  }
  const fromDay = requested.from.slice(0, 10);
  const toDay = requested.toExclusive.slice(0, 10);
  const previousDay = shiftCalendarDay(toDay, -1);
  const days = calendarDaysInclusive(fromDay, previousDay);
  if (days < 1 || days > USER_SEARCH_DAYS) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, `关键词搜索时间范围不能超过 ${USER_SEARCH_DAYS} 个自然日`);
  }
  return requested;
}

/** MySQL 服务端 MAX_EXECUTION_TIME 与 mysql2/Db 超时都走快速失败，不降级重扫。 */
export function isSearchTimeoutError(err: unknown): boolean {
  if (err == null || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errno?: unknown; name?: unknown; message?: unknown };
  return e.name === 'DbTimeoutError'
    || e.code === 'PROTOCOL_SEQUENCE_TIMEOUT'
    || e.code === 'ER_QUERY_TIMEOUT'
    || e.errno === 3024
    || /query execution was interrupted|query timeout|数据库.*超时/i.test(String(e.message ?? ''));
}

/**
 * 管理端关键词搜索的命中会话上限：超过即视为「命中过多」，调用方退回逐会话 EXISTS 口径。
 * 上限只用于限制一次性列举的规模，不改变召回结果（截断即切换口径，绝不丢命中）。
 *
 * 取值远高于单库活跃会话量级（7 天窗口几百个），让常用词也能走「一次扫描 + id 回填」的快路径；
 * 真正退回 EXISTS 的只剩 `range=ALL` 下的高频词。
 */
export const ADMIN_MATCHED_SESSION_LIMIT = 2000;

/** 管理端关键词结果缓存：同条件翻页 / 重复搜索直接复用，TTL 内新增消息可能延迟可见。 */
export const ADMIN_KEYWORD_CACHE_TTL_MS = 60_000;
export const ADMIN_KEYWORD_CACHE_MAX = 50;

/*
 * 管理端关键词召回为什么不用 ngram 全文索引（2026-11-30 实测，MySQL 8.0.22）：
 *
 * 全文索引对**稀有词**确实只要 10~40ms（比窗口内 LIKE 扫描的 1.6s 快两个量级），但它无法被
 * 安全地限时——`MAX_EXECUTION_TIME` 在 `FULLTEXT initialization` 阶段被忽略，从另一条连接
 * `KILL QUERY` 也中断不了这个阶段，单条探针实测可跑几十秒。放进请求链路等于把「搜索慢」
 * 换成「搜索可能挂住请求并压库」，因此管理端只用窗口内单次 LIKE 扫描 + 结果缓存。
 */

export function indexOfIgnoreCase(text: string, keyword: string): number {
  return text.toLowerCase().indexOf(keyword.toLowerCase());
}

export function buildSnippet(text: string | null, keyword: string | null, extraTerms?: string[]): string | null {
  if (text == null) return null;
  const terms = (extraTerms != null && extraTerms.length > 0 ? extraTerms : [keyword ?? ''])
    .map((term) => term.trim())
    .filter((term) => term.length > 0);
  if (terms.length === 0) return null;
  let best = -1;
  let bestLen = 0;
  for (const term of terms) {
    const idx = indexOfIgnoreCase(text, term);
    if (idx >= 0 && (best < 0 || idx < best)) {
      best = idx;
      bestLen = term.length;
    }
  }
  if (best < 0) return null;
  let ctx = SNIPPET_CONTEXT_CHARS;
  if (bestLen + ctx * 2 > SNIPPET_MAX_LENGTH) {
    ctx = Math.max(0, Math.floor((SNIPPET_MAX_LENGTH - bestLen) / 2));
  }
  const start = Math.max(0, best - ctx);
  const end = Math.min(text.length, best + bestLen + ctx);
  const body = text.slice(start, end);
  return (start > 0 ? '…' : '') + body + (end < text.length ? '…' : '');
}
