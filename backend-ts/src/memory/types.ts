/** 记忆作用域：USER 用户级（跨 Agent、跨工作区）/ PROJECT 项目级（绑定 session.projectKey）。 */
import type { MemoryScope, MemoryStatus, MemorySource } from '@mao/contracts';

export type { MemoryScope, MemoryStatus, MemorySource };

/** memory_item 表行。 */
export interface MemoryItemRow {
  id?: number;
  userId?: number;
  scope?: string | null;
  projectKey?: string | null;
  content?: string | null;
  source?: string | null;
  status?: string | null;
  /** DISMISSED 行来源：USER=用户/管理员显式忽略；EVICTED=D14 溢出自动淘汰；ACTIVE 期间值陈旧不读。 */
  dismissReason?: string | null;
  dedupHash?: string | null;
  originSessionId?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

/** 用户自动收集开关偏好行（无行视为关闭：默认关闭，需用户显式开启，见技术方案 D9 实施调整）。 */
export interface UserMemoryPreferenceRow {
  userId?: number;
  autoCaptureEnabled?: number;
}

/** 用户自定义采集规则行（2026-12-23 技术方案 §4.1）。`enabled` 为 0|1 数值，VO 转换时转 boolean。 */
export interface MemoryCaptureRuleRow {
  id?: number;
  userId?: number;
  content?: string | null;
  enabled?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

/** 采集规则 VO（不含 userId：单用户路由不暴露归属字段）。 */
export interface MemoryRuleVO {
  id: number;
  content: string;
  enabled: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

/** 注入系统提示词的记忆提示（harness 域引用，memory 域产出）。 */
export interface MemoryHint {
  /** 记忆条目 id：供上下文透视 manifest 收集本次注入了哪些条目（技术方案 5.2 决策 3）。 */
  id?: number;
  scope: MemoryScope;
  projectKey: string | null;
  content: string;
}

/** 列表/详情 VO。 */
export interface MemoryItemVO {
  id: number;
  userId: number;
  scope: MemoryScope;
  projectKey: string | null;
  content: string;
  source: MemorySource;
  status: MemoryStatus;
  originSessionId: number | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** 分页列表 VO（模式同 admin 会话列表 records/total/current/size）。 */
export interface MemoryPageVO {
  records: MemoryItemVO[];
  total: number;
  current: number;
  size: number;
}

export interface MemoryListQuery {
  /** 归属用户；null/缺省=跨用户（仅 admin 路由可用，D5 强制过滤由路由层保证） */
  userId?: number | null;
  scope?: MemoryScope | null;
  projectKey?: string | null;
  status?: MemoryStatus | null;
  /** 关键词过滤：对 content / project_key 做 LIKE 包含匹配（通配符按字面转义）。 */
  keyword?: string | null;
  source?: MemorySource | null;
  /** 更新时间范围（闭区间，路由层规范化为 YYYY-MM-DD 00:00:00 / 23:59:59）。 */
  updatedFrom?: string | null;
  updatedTo?: string | null;
  page: number;
  pageSize: number;
}

/** 项目下拉数据源行（session 表去重投影，workspace 供渠道判定复用）。 */
export interface SessionProjectKeyRow {
  projectKey: string;
  workspace: string | null;
}

export const MEMORY_CONTENT_MAX_LENGTH = 500;
export const MEMORY_ACTIVE_LIMIT = 200;
export const MEMORY_INJECT_USER_LIMIT = 8;
export const MEMORY_INJECT_PROJECT_LIMIT = 12;
export const MEMORY_PROJECT_KEY_MAX_LENGTH = 128;

/** 采集规则单条长度上限（字符护栏，不是条数上限；2026-12-23 技术方案 §4.1）。 */
export const MEMORY_RULE_CONTENT_MAX_LENGTH = 500;

/** 采集规则拼进抽取 prompt 的总字符预算（存储/UI 不设条数上限，prompt 侧防上下文溢出，见技术方案 §4.4）。 */
export const MEMORY_RULE_PROMPT_MAX_CHARS = 2000;

/** 抽取输出条目上限与单条内容上限（技术方案 5.6）。 */
export const MEMORY_EXTRACT_MAX_ITEMS = 3;
export const MEMORY_EXTRACT_CONTENT_MAX_LENGTH = 120;

/** 抽取输入：最后一轮 USER 消息规范化后不足该字数直接短路（技术方案 D11）。 */
export const MEMORY_EXTRACT_MIN_USER_MESSAGE_LENGTH = 20;

/** 抽取输入截断护栏：USER 消息与 ASSISTANT 答复各截取的最大字符数。 */
export const MEMORY_EXTRACT_INPUT_MAX_CHARS = 6000;

/** 负面约束集上限：用户显式忽略（dismiss_reason=USER）行的 content 进入抽取 prompt 的条数上限（D13；系统淘汰行 EVICTED 自 2026-11-15 方案 E2 起不进该集合）。 */
export const MEMORY_EXTRACT_DISMISSED_HINT_LIMIT = 50;

export const MEMORY_SCOPES = ['USER', 'PROJECT'] as const satisfies readonly MemoryScope[];
export const MEMORY_STATUSES = ['ACTIVE', 'DISMISSED'] as const satisfies readonly MemoryStatus[];
