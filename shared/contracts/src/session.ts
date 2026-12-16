/**
 * 会话搜索契约。`/v1/sessions/search` 在用户选择的 1～7 个自然日内搜索用户消息，
 * 按会话分组返回有限示例，不再计算全量总数。
 */

/** 单条命中消息 */
export interface MessageSearchHit {
  messageId: number;
  role: string;
  snippet: string;
  createdAt: string | null;
}

/** 按会话分组的搜索结果 */
export interface MessageSearchGroup {
  sessionId: number;
  title?: string | null;
  sessionType?: string | null;
  parentSessionId?: number | null;
  /** 边路会话所属的根主会话 id；主会话即自身 id；孤儿缺省 null */
  rootSessionId?: number | null;
  updatedAt?: string | null;
  phase?: string | null;
  status?: string | null;
  agentId?: number | null;
  agentName?: string | null;
  /** 可见示例条数；为保护数据库，每会话最多返回 2 条，不代表会话总命中数。 */
  hitCount: number;
  hits: MessageSearchHit[];
}

export interface MessageSearchResult {
  items: MessageSearchGroup[];
  /** 达到会话候选数或返回数上限时为 true；不再提供精确总数。 */
  truncated: boolean;
}

/**
 * 会话来源（事实标签，不是授权依据）：与后端 `SESSION_SOURCE_VALUES`
 * （backend-ts/src/session/session.repository.ts）逐值一致——
 * 两端汉化表用 `Record<SessionSource, string>` 声明，漏项编译期即失败；
 * 后端闭集另有 `satisfies` + `_AssertExhaustive` 双向断言，漏一端即 tsc 失败。
 * 客户端可自报值：'web'（浏览器）/ 'embed'（Embed SDK）/ 'desktop'（桌面 Electron）/
 * 'cli'（mao-agent）/ 'android'（安卓 Capacitor 壳）；
 * 'feishu'/'dingtalk'/'weixin'/'signal'/'openapi' 只能由各通道创建会话的内部调用方写入
 * （防伪造分组归属）。
 */
export type SessionSource = 'web' | 'embed' | 'desktop' | 'cli' | 'android' | 'feishu' | 'dingtalk' | 'weixin' | 'signal' | 'openapi';

/** 当前任务代次的调度状态；revision 在会话内单调递增，与单轮 phase 独立。 */
export interface SessionDispatchSnapshot {
  sessionId: number;
  revision: number;
  mainState: 'IDLE' | 'RUNNING' | 'WAITING_SUBAGENTS';
  activeChildren: number;
  unhandledResults: number;
  /** QUEUE_PAUSED 只阻止旧消息自动出队，不表示还需要恢复后台任务。 */
  queuePausedReason: 'CHILDREN_ACTIVE' | 'RESULTS_PENDING' | 'WAKE_RESERVED' | 'RECOVERY_REQUIRED' | 'QUEUE_PAUSED' | null;
  queuedCount: number;
  /** 仅供输入区提示，最终以服务端准入回执为准。 */
  canSendNow: boolean;
  canStopTask: boolean;
}

