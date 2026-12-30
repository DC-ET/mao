import type { MessageRepository } from './session.repository.js';
import type { LlmCallRepository, LlmCallRow } from '../usage/llm-call.repository.js';
import { estimatedStartMs, sumCostMicros, wallClockMs } from './run-window.js';
import type { SessionActivityRepository } from './activity.repository.js';
import type { SessionCompactionEventRepository } from './session-compaction.repository.js';
import type { Message, SessionActivity, SessionCompactionEvent } from './types.js';
import { javaLocalDateTimeString } from '../common/datetime.js';
import { isMultimodalContentParts } from '../common/multimodal-content.js';
import { isCancelledError } from '../common/llm-cancel.js';
import { USER_HIDDEN_TOOL_NAMES } from '../harness/tool/user-hidden-tools.js';
import { stripPromptSectionsForDisplay } from './util/prompt-sections.js';
import type {
  RunTracePageVO,
  RunTraceVO,
  TraceMarkerVO,
  TraceRoundVO,
  TraceSegmentVO,
  TraceSideCallVO,
  TraceToolVO,
  UnattributedGroupVO,
} from './session-vo.js';
import { parseJsonObjectSafe } from '../common/safe-json.js';
import type { ToolApprovalMarkMode } from '@mao/contracts';

/**
 * run 轨迹读模型（技术方案 2026-10-09-run-trace §5.2）。
 *
 * 归属口径（D3）：有 tool_call_id 就按消息归；没有则按时间窗放进某个 run 的「未挂到轮」，
 * 或第一页的会话级「未归属」，不对秒级 created_at 猜轮。墙钟按「结束时刻 − duration」
 * 估算起点（D5）；慢 / 贵阈值由路由钳制后传入，服务端只比较。
 *
 * 秒级时钟下的挂轮放宽：llm_call.created_at 是调用结束时刻、message.created_at 是消息
 * 落库时刻，同为秒级 DATETIME。流收尾与 afterStream 落库在同一程序块先后执行，几乎总
 * 落在同一秒，因此候选判定用「不晚于」（<=）而非「严格早于」。同秒仍有多条未占用候选
 * （空响应重试）时不猜，留 unplacedTools。
 */
export interface RunTraceQuery {
  /** 翻页锚点：只取 id 小于它的 run；null = 第一页（最新） */
  beforeRunId: number | null;
  /** 每页 run 数（路由已钳到 1–50，服务端不再判断合法性） */
  limit: number;
  slowMs: number;
  /** 单轮成本阈值（价格填写口径的金额），仅供展示 / 文档口径，判定读 expensiveCostMicros */
  expensiveCost: number;
  /**
   * 与 expensiveCost 等值的微元整数（路由一次性换算）。服务端循环内只比整数，
   * 避免对每条轮次重复做浮点乘法、在阈值边界上抖动。
   * cost_micros 为 null（该轮模型未配价）时一律不算贵。
   */
  expensiveCostMicros: number;
}

/** 「贵」阈值默认值：价格填写口径的金额（元）。与桌面端 DEFAULT_TRACE_THRESHOLDS 保持一致。 */
export const DEFAULT_EXPENSIVE_COST = 0.5;
/** 阈值下限：千分之一元，与 formatCost 的三位小数精度对齐。 */
export const EXPENSIVE_COST_MIN = 0.001;
/** 阈值上限：一次调用一千元，足以覆盖任何单轮。 */
export const EXPENSIVE_COST_MAX = 1000;

/** 金额阈值 → 微元整数（先钳制再换算，防止越界值溢出比较口径）。 */
export function expensiveCostToMicros(cost: number): number {
  const bounded = Math.min(EXPENSIVE_COST_MAX, Math.max(EXPENSIVE_COST_MIN, cost));
  return Math.round(bounded * 1_000_000);
}

/** 多个 run 时间窗 [lower, upper) 的并集外边界；任一侧任一窗开放则该侧开放。 */
function activityWindowBounds(windows: Array<{ lower: string | null; upper: string | null }>): {
  lower: string | null;
  upper: string | null;
} {
  let lower: string | null = null;
  let upper: string | null = null;
  let lowerOpen = false;
  let upperOpen = false;
  for (const window of windows) {
    if (window.lower == null) lowerOpen = true;
    else if (lower == null || window.lower < lower) lower = window.lower;
    if (window.upper == null) upperOpen = true;
    else if (upper == null || window.upper > upper) upper = window.upper;
  }
  return { lower: lowerOpen ? null : lower, upper: upperOpen ? null : upper };
}

/** 合并多路活动查询结果，按主键升序（与旧全会话查询的 id ASC 顺序一致）并去重。 */
function mergeActivities(...lists: SessionActivity[][]): SessionActivity[] {
  const byId = new Map<number, SessionActivity>();
  const rest: SessionActivity[] = [];
  for (const list of lists) {
    for (const activity of list) {
      if (activity.id != null) byId.set(activity.id, activity);
      else rest.push(activity);
    }
  }
  return [...byId.values(), ...rest].sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
}

/** 一条助手消息声明的工具调用（tool_calls 数组元素）。 */
interface DeclaredToolCall {
  id: string;
  name: string;
  argumentsJson: string | null;
}

interface ToolDecl {
  runIndex: number;
  message: Message;
  call: DeclaredToolCall;
}

interface RunInput {
  anchor: Message;
  /** 消息 id 区间排他上界（下一条现存用户消息 id）；null = 开放 */
  upperId: number | null;
  /** LLM 时间窗上界；null = 开放 */
  upperCreatedAt: string | null;
  messages: Message[];
  calls: LlmCallRow[];
}

const AGENT_SCENE = 'agent';
/** 委派类工具：delegate / delegate_followup 为旧版（仅历史会话出现），spawn_subagent / subagent_followup 为现役后台子代理。 */
const DELEGATE_TOOLS = new Set(['delegate', 'delegate_followup', 'spawn_subagent', 'subagent_followup']);

export class RunTraceService {
  constructor(
    private readonly messageRepo: MessageRepository,
    private readonly llmCallRepo: LlmCallRepository,
    private readonly activityRepo: SessionActivityRepository,
    private readonly compactionEventRepo: SessionCompactionEventRepository,
  ) {}

  async buildTrace(sessionId: number, query: RunTraceQuery): Promise<RunTracePageVO> {
    // 多取的一条只用于判断 hasMore，然后丢掉，不裁剪本页最老一个 run
    const anchors = await this.messageRepo.selectUserStarts(sessionId, query.beforeRunId, query.limit + 1);
    const hasMore = anchors.length > query.limit;
    const pageAnchors = hasMore ? anchors.slice(0, query.limit) : anchors;
    if (pageAnchors.length === 0 && query.beforeRunId != null) {
      return { runs: [], hasMore: false, unattributed: null };
    }

    if (pageAnchors.length === 0) {
      // 会话没有任何用户消息：全部调用与活动进未归属（无用户消息通常不存在长会话）
      const [calls, activities] = await Promise.all([
        this.llmCallRepo.selectBySessionWindow(sessionId, null, null),
        this.activityRepo.selectBySessionWindow(sessionId, null, null),
      ]);
      return { runs: [], hasMore: false, unattributed: buildUnattributed(calls, activities, query) };
    }

    const firstPage = query.beforeRunId == null;
    const ascendingAnchors = [...pageAnchors].sort((a, b) => a.id! - b.id!);
    // 本页最上方 run 的时间窗上界是它的下一条现存用户消息（第一页最新 run 上界开放）；
    // 第一页的未归属边界只查会话首条用户消息，不再拉全量用户消息时间戳。
    const [topBoundary, firstUserStamp] = await Promise.all([
      firstPage
        ? Promise.resolve(null)
        : this.messageRepo.selectNextUserStamp(sessionId, ascendingAnchors[ascendingAnchors.length - 1].id!),
      firstPage ? this.messageRepo.selectFirstUserStamp(sessionId) : Promise.resolve(null),
    ]);
    const firstUserCreatedAt = firstUserStamp?.createdAt ?? null;

    // 页内相邻用户消息即每个 run 的排他上界；最上方一条用 topBoundary。
    const upperById = new Map<number, { upperId: number | null; upperCreatedAt: string | null }>();
    ascendingAnchors.forEach((anchor, index) => {
      const next = index + 1 < ascendingAnchors.length ? ascendingAnchors[index + 1] : topBoundary;
      upperById.set(anchor.id!, { upperId: next?.id ?? null, upperCreatedAt: next?.createdAt ?? null });
    });
    const activityBounds = activityWindowBounds(
      pageAnchors.map((anchor) => ({
        lower: anchor.createdAt ?? null,
        upper: upperById.get(anchor.id!)?.upperCreatedAt ?? null,
      })),
    );

    // 每个 run 的消息主干 / 时间窗 LLM 调用、本页时间窗活动、第一页未归属活动并行取
    const [runInputs, windowActivities, beforeFirstActivities] = await Promise.all([
      Promise.all(pageAnchors.map(async (anchor) => {
        const runBounds = upperById.get(anchor.id!)!;
        const [messages, calls] = await Promise.all([
          this.messageRepo.selectRange(sessionId, anchor.id!, runBounds.upperId),
          this.llmCallRepo.selectBySessionWindow(sessionId, anchor.createdAt ?? null, runBounds.upperCreatedAt),
        ]);
        return { anchor, upperId: runBounds.upperId, upperCreatedAt: runBounds.upperCreatedAt, messages, calls };
      })),
      this.activityRepo.selectBySessionWindow(sessionId, activityBounds.lower, activityBounds.upper),
      firstPage && firstUserCreatedAt != null
        ? this.activityRepo.selectBySessionWindow(sessionId, null, firstUserCreatedAt)
        : Promise.resolve([] as SessionActivity[]),
    ]);

    // 消息索引：tool_call_id -> 声明它的助手消息 / 工具消息（只索引本页 run 的现存消息）
    const { declByCallId, toolMessageByCallId } = indexRunMessages(runInputs);

    // 迟到活动兜底：本页消息声明、但 created_at 落在本页时间窗之外的 tool_call_id 精确补查
    const loadedActivities = mergeActivities(windowActivities, beforeFirstActivities);
    const loadedCallIds = new Set<string>();
    for (const activity of loadedActivities) {
      const callId = parseDetailToolCallId(activity.detailJson);
      if (callId != null) loadedCallIds.add(callId);
    }
    const missingDeclaredCallIds = [...declByCallId.keys()].filter((callId) => !loadedCallIds.has(callId));
    const lateActivities = missingDeclaredCallIds.length > 0
      ? await this.activityRepo.selectBySessionAndToolCallIds(sessionId, missingDeclaredCallIds)
      : [];
    const activities = mergeActivities(loadedActivities, lateActivities);

    const compactionEvents = await this.compactionEventRepo.selectBySessionId(sessionId);

    // 活动归属：有 tool_call_id 且对得上本页现存消息 → 按消息归（即使 created_at 落在窗外）；
    // 对得上全会话消息但声明消息不在本页 → 归属另一个 run，本页不出现；
    // 其余按时间窗放进某个 run；再否则第一页且早于首条用户消息 → 未归属
    const { activitiesByRun, activityByCallId, unattributedActivities } = await this.attributeActivities(
      sessionId,
      activities,
      runInputs,
      declByCallId,
      { firstPage, firstUserCreatedAt },
    );

    const runs = runInputs.map((input, runIndex) =>
      this.buildRun(input, activitiesByRun[runIndex], compactionEvents, toolMessageByCallId, activityByCallId, query),
    );

    const unattributed = firstPage
      ? buildUnattributed(
        await this.llmCallRepo.selectBySessionWindow(sessionId, null, firstUserCreatedAt),
        unattributedActivities,
        query,
      )
      : null;

    return { runs, hasMore, unattributed };
  }

  /**
   * 活动归属口径：
   * 有 tool_call_id 且对得上本组现存消息 → 按消息归（即使 created_at 落在窗外）；
   * 对得上全会话消息但声明消息不在本组 → 归属另一个 run，本组不出现；
   * 其余按时间窗放进某个 run；再否则 firstPage 且早于首条用户消息 → 未归属。
   */
  private async attributeActivities(
    sessionId: number,
    activities: SessionActivity[],
    runInputs: RunInput[],
    declByCallId: Map<string, ToolDecl>,
    options: { firstPage: boolean; firstUserCreatedAt: string | null },
  ): Promise<{
    activitiesByRun: SessionActivity[][];
    activityByCallId: Map<string, SessionActivity>;
    unattributedActivities: SessionActivity[];
  }> {
    // 跨页守卫只查候选活动里对不上本页消息的 tool_call_id（有界返回，不全量解析工具声明）
    const unmatchedCallIds = new Set<string>();
    for (const activity of activities) {
      const toolCallId = parseDetailToolCallId(activity.detailJson);
      if (toolCallId != null && !declByCallId.has(toolCallId)) unmatchedCallIds.add(toolCallId);
    }
    const declaredElsewhere = unmatchedCallIds.size > 0
      ? new Set(await this.messageRepo.selectDeclaredToolCallIds(sessionId, [...unmatchedCallIds]))
      : new Set<string>();

    const activityByCallId = new Map<string, SessionActivity>();
    const activitiesByRun: SessionActivity[][] = runInputs.map(() => []);
    const unattributedActivities: SessionActivity[] = [];
    for (const activity of activities) {
      const toolCallId = parseDetailToolCallId(activity.detailJson);
      if (toolCallId != null) {
        const decl = declByCallId.get(toolCallId);
        if (decl != null) {
          activityByCallId.set(toolCallId, activity);
          activitiesByRun[decl.runIndex].push(activity);
          continue;
        }
        // 迟到插入：created_at 已落进别的 run 时间窗，但 tool_call_id 对准的助手消息
        // 属于另一个 run。按时间窗兜底会让它在两组各出现一次、成败重复计数，
        // 因此直接不出现（定位到归属 run 时才按消息正确归属）。
        if (declaredElsewhere.has(toolCallId)) continue;
      }
      const runIndex = findRunIndexByTime(runInputs, activity.createdAt ?? null);
      if (runIndex >= 0) {
        activitiesByRun[runIndex].push(activity);
      } else if (options.firstPage && isBefore(activity.createdAt, options.firstUserCreatedAt)) {
        unattributedActivities.push(activity);
      }
      // 其余情况属于别的 run，本组不出现
    }
    return { activitiesByRun, activityByCallId, unattributedActivities };
  }

  private buildRun(
    input: RunInput,
    runActivities: SessionActivity[],
    compactionEvents: SessionCompactionEvent[],
    toolMessageByCallId: Map<string, Message>,
    activityByCallId: Map<string, SessionActivity>,
    query: RunTraceQuery,
  ): RunTraceVO {
    const { anchor, upperId, messages, calls } = input;
    // 编辑重发：锚点被更新过 → created_at < updated_at 的调用归「编辑前」，更早的执行合并进该段
    const editBoundary = isAfter(anchor.updatedAt, anchor.createdAt) ? anchor.updatedAt ?? null : null;

    const agentCalls = calls.filter((c) => c.scene === AGENT_SCENE);
    const beforeRounds: TraceRoundVO[] = [];
    const currentRounds: TraceRoundVO[] = [];
    /** 当前段的轮与来源调用并行保留：工具组挂轮后要按调用 id 记账「已被占用」 */
    const currentRoundEntries: Array<{ call: LlmCallRow; round: TraceRoundVO }> = [];
    for (const call of agentCalls) {
      const round = toRoundVO(call, 0, query);
      if (editBoundary != null && isBefore(call.createdAt, editBoundary)) {
        round.seq = beforeRounds.length + 1;
        beforeRounds.push(round);
      } else {
        round.seq = currentRounds.length + 1;
        currentRounds.push(round);
        currentRoundEntries.push({ call, round });
      }
    }
    const sideCalls = calls.filter((c) => c.scene !== AGENT_SCENE).map(toSideCallVO);

    // 工具组：现存助手消息的 tool_calls 与工具消息、活动按 tool_call_id 配成一组
    const beforeUnplaced: TraceToolVO[] = [];
    const currentUnplaced: TraceToolVO[] = [];
    const groupedActivityIds = new Set<number>();
    const claimedCallIds = new Set<number>();
    for (const message of messages) {
      if (message.role !== 'ASSISTANT' || message.toolCalls == null) continue;
      const declared = parseToolCalls(message.toolCalls);
      if (declared.length === 0) continue;
      const tools: TraceToolVO[] = [];
      for (const call of declared) {
        // 用户隐藏工具（report_issue，2026-11-27 §6.3 #6）：轨迹主 VO 按名过滤声明调用；
        // 对应活动行本就不落库（WS listener 跳过 recordActivity），activityByCallId 查无此物。
        if (USER_HIDDEN_TOOL_NAMES.has(call.name)) continue;
        const activity = activityByCallId.get(call.id);
        if (activity?.id != null) groupedActivityIds.add(activity.id);
        tools.push(toToolVO(call, toolMessageByCallId.get(call.id), activity));
      }
      // 该消息的声明调用全是隐藏工具：无可展示工具，也不做挂轮认领（认领了也只是 push 空数组，
      // 反而会占用候选调用、干扰后续消息的工具挂轮）。
      if (tools.length === 0) continue;
      // 挂轮：当前段内 created_at 不晚于该助手消息、且尚未被占用的最后一条 agent 调用。
      // 候选池限定当前段——对得上现存消息的工具永远归当前段（编辑前的助手消息已被截断）。
      //
      // 为何允许同秒（<=）：llm_call.created_at 是调用结束时刻、message.created_at 是
      // 消息落库时刻。流式响应收尾与 afterStream 的落库在同一个程序块里先后执行，几乎
      // 总落在同一秒。V142 已把这两列提升为 DATETIME(3)，毫秒正常可区分先后；但历史行
      // 仍是秒级（MySQL 补 .000），「同秒也认」作为兼容存量行的兜底保留，不能删。
      const candidates = currentRoundEntries.filter((entry) =>
        entry.call.id != null && !claimedCallIds.has(entry.call.id) && notAfter(entry.call.createdAt, message.createdAt),
      );
      const last = candidates.length > 0 ? candidates[candidates.length - 1] : null;
      // 时间戳完全相同（历史秒级行的同秒，或时钟回拨）→ 无法判定先后，不猜
      const ambiguous = last != null && candidates.some((entry) => entry !== last && eqTs(entry.call.createdAt, last.call.createdAt));
      if (last == null || ambiguous) {
        currentUnplaced.push(...tools);
      } else {
        claimedCallIds.add(last.call.id!);
        last.round.tools.push(...tools);
      }
    }

    // 未配进任何工具组的活动（历史行 / 对不上现存消息的截断旧工具）
    for (const activity of runActivities) {
      if (activity.id != null && groupedActivityIds.has(activity.id)) continue;
      const tool = activityToToolVO(activity);
      if (editBoundary != null && isBefore(activity.createdAt, editBoundary)) {
        beforeUnplaced.push(tool);
      } else {
        currentUnplaced.push(tool);
      }
    }

    const segments: TraceSegmentVO[] = [];
    if (beforeRounds.length > 0 || beforeUnplaced.length > 0) {
      segments.push({ kind: 'before_edit', rounds: beforeRounds, unplacedTools: beforeUnplaced });
    }
    segments.push({ kind: 'current', rounds: currentRounds, unplacedTools: currentUnplaced });

    const markers: TraceMarkerVO[] = [];
    for (const event of compactionEvents) {
      const boundary = event.boundaryMsgId;
      // 压缩只按 boundary_msg_id 硬归属，不拿 created_at 去对 llm_call
      if (boundary == null || boundary < anchor.id!) continue;
      if (upperId != null && boundary >= upperId) continue;
      markers.push({
        kind: 'compaction',
        atMessageId: boundary,
        detail: `${event.triggerMode} · 压缩 ${event.compactedMessageCount ?? 0} 条消息 · 节省 ${event.savedTokens ?? 0} tokens`,
      });
    }

    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;
    let cacheCreationTokens = 0;
    for (const call of calls) {
      promptTokens += call.promptTokens ?? 0;
      completionTokens += call.completionTokens ?? 0;
      cachedTokens += call.cachedTokens ?? 0;
      cacheCreationTokens += call.cacheCreationTokens ?? 0;
    }
    // 窗口内没有任何调用时同样没有账可算；任一行未配价则合计为 null
    const costMicros = sumCostMicros(calls);

    // 工具成败只数挂上了轮或 unplacedTools 里、且状态明确的活动；null duration 不影响计数
    let toolSuccess = 0;
    let toolError = 0;
    for (const activity of runActivities) {
      if (activity.status === 'SUCCESS') toolSuccess++;
      else if (activity.status === 'ERROR') toolError++;
    }

    return {
      runId: anchor.id!,
      userMessagePreview: previewOf(anchor.content),
      startedAt: javaLocalDateTimeString(anchor.createdAt),
      segments,
      sideCalls,
      subagentLinks: collectSubagentLinks(messages, toolMessageByCallId),
      markers,
      totals: {
        wallClockMs: wallClockMs([
          ...calls.map((c) => ({ createdAt: c.createdAt ?? null, durationMs: c.durationMs ?? null })),
          ...runActivities.map((a) => ({ createdAt: a.createdAt ?? null, durationMs: a.durationMs ?? null })),
        ]),
        costMicros,
        promptTokens,
        completionTokens,
        cachedTokens,
        cacheCreationTokens,
        toolSuccess,
        toolError,
      },
    };
  }
}

function toRoundVO(call: LlmCallRow, seq: number, query: RunTraceQuery): TraceRoundVO {
  const promptTokens = call.promptTokens ?? 0;
  const completionTokens = call.completionTokens ?? 0;
  const cachedTokens = call.cachedTokens ?? 0;
  const cacheCreationTokens = call.cacheCreationTokens ?? 0;
  const durationMs = call.durationMs ?? 0;
  const errorMessage = call.errorMessage ?? null;
  return {
    seq,
    modelName: call.modelName ?? null,
    scene: AGENT_SCENE,
    createdAt: call.createdAt ?? null,
    // 轮次行下钻的定位 key（历史行理论上恒有值，为兜底仍声明 null）
    llmCallId: call.id ?? null,
    // 时间条带起点：与 wallClockMs 同一估算口径（created_at 是结束时刻）
    startedAtMs: estimatedStartMs(call.createdAt, call.durationMs),
    provider: call.provider ?? null,
    durationMs,
    firstTokenMs: call.firstTokenMs ?? null,
    retryCount: call.retryCount ?? 0,
    success: call.success === 1,
    // 取消也会在 finally 落库：只认 error_message 含取消标记，不计失败
    interrupted: isCancelledError(errorMessage),
    errorMessage,
    promptTokens,
    completionTokens,
    cachedTokens,
    cacheCreationTokens,
    costMicros: call.costMicros ?? null,
    slow: durationMs >= query.slowMs,
    // 「贵」看单轮成本，与模型价格配置联动；未配价（cost_micros 为 null）一律不算贵。
    // promptTokens 是总输入（含缓存命中/写入），与成本判定无关，缓存分项也不能再加一次。
    expensive: call.costMicros != null && call.costMicros >= query.expensiveCostMicros,
    tools: [],
  };
}

function toSideCallVO(call: LlmCallRow): TraceSideCallVO {
  return {
    scene: call.scene ?? 'unknown',
    modelName: call.modelName ?? null,
    createdAt: call.createdAt ?? null,
    startedAtMs: estimatedStartMs(call.createdAt, call.durationMs),
    provider: call.provider ?? null,
    durationMs: call.durationMs ?? 0,
    promptTokens: call.promptTokens ?? 0,
    completionTokens: call.completionTokens ?? 0,
    cachedTokens: call.cachedTokens ?? 0,
    cacheCreationTokens: call.cacheCreationTokens ?? 0,
    costMicros: call.costMicros ?? null,
    success: call.success === 1,
  };
}

function toToolVO(call: DeclaredToolCall, toolMessage: Message | undefined, activity: SessionActivity | undefined): TraceToolVO {
  return {
    toolCallId: call.id || null,
    name: call.name,
    target: activity?.target ?? extractTarget(call.name, call.argumentsJson),
    // 状态以活动行为权威；没有活动行（写入失败 / 极早期）才回退工具消息内容启发式
    status: activity?.status ?? heuristicStatus(toolMessage?.content),
    durationMs: activity?.durationMs ?? null,
    // 时间条带起点：活动 created_at 是结束时刻，与 llm_call 同一估算口径
    startedAtMs: estimatedStartMs(activity?.createdAt, activity?.durationMs),
    // 审批标记：先读工具消息 metadataJson，没有再用活动 detail_json
    approvalMark: approvalMarkLabel(parseMetadataMark(toolMessage?.metadata)) ?? approvalMarkLabel(parseDetailMark(activity?.detailJson)),
    actor: parseActor(activity?.detailJson),
  };
}

function activityToToolVO(activity: SessionActivity): TraceToolVO {
  return {
    toolCallId: parseDetailToolCallId(activity.detailJson),
    // 历史行与截断旧工具没有工具名可对：summary 是当时最具体的记录
    name: activity.summary ?? activity.type ?? '工具',
    target: activity.target ?? null,
    status: activity.status ?? 'SUCCESS',
    durationMs: activity.durationMs ?? null,
    startedAtMs: estimatedStartMs(activity.createdAt, activity.durationMs),
    approvalMark: approvalMarkLabel(parseDetailMark(activity.detailJson)),
    actor: parseActor(activity.detailJson),
  };
}

function parseActor(detailJson: string | null | undefined): 'user' | 'agent' | null {
  const actor = parseJsonObjectSafe(detailJson)?.actor;
  return actor === 'user' || actor === 'agent' ? actor : null;
}

function buildUnattributed(calls: LlmCallRow[], activities: SessionActivity[], query: RunTraceQuery): UnattributedGroupVO | null {
  if (calls.length === 0 && activities.length === 0) return null;
  // 未归属组不做轮 / 旁路之分：llm_call 原样成行，scene 携带真实值
  const rounds = calls.map((call, i) => ({ ...toRoundVO(call, i + 1, query), scene: call.scene ?? 'unknown' }));
  const tools = activities.map(activityToToolVO);
  const stamps = [
    ...calls.map((c) => c.createdAt ?? null),
    ...activities.map((a) => a.createdAt ?? null),
  ].filter((s): s is string => s != null);
  return {
    count: rounds.length + tools.length,
    startedAt: stamps.length > 0 ? javaLocalDateTimeString(stamps.reduce((a, b) => (a <= b ? a : b))) : null,
    endedAt: stamps.length > 0 ? javaLocalDateTimeString(stamps.reduce((a, b) => (a >= b ? a : b))) : null,
    rounds,
    tools,
  };
}

function collectSubagentLinks(messages: Message[], toolMessageByCallId: Map<string, Message>): Array<{ sessionId: number; title: string | null }> {
  const links: Array<{ sessionId: number; title: string | null }> = [];
  const seen = new Set<number>();
  for (const message of messages) {
    if (message.role !== 'ASSISTANT' || message.toolCalls == null) continue;
    for (const call of parseToolCalls(message.toolCalls)) {
      if (!DELEGATE_TOOLS.has(call.name.toLowerCase())) continue;
      // 解析失败就不出链接；失败结果上的同名字段同样解析
      const childSessionId = parseChildSessionId(toolMessageByCallId.get(call.id)?.content);
      if (childSessionId == null || seen.has(childSessionId)) continue;
      seen.add(childSessionId);
      links.push({ sessionId: childSessionId, title: taskLabel(call.argumentsJson) });
    }
  }
  return links;
}

function parseToolCalls(raw: string | null | undefined): DeclaredToolCall[] {
  if (raw == null || raw.trim() === '') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const calls: DeclaredToolCall[] = [];
    for (const entry of parsed) {
      if (entry == null || typeof entry !== 'object') continue;
      const node = entry as Record<string, unknown>;
      const id = node.id != null ? String(node.id) : '';
      if (id === '') continue;
      const fn = (node.function ?? {}) as Record<string, unknown>;
      calls.push({
        id,
        name: fn.name != null ? String(fn.name) : '',
        argumentsJson: typeof fn.arguments === 'string' ? fn.arguments : null,
      });
    }
    return calls;
  } catch {
    return [];
  }
}

function parseDetailToolCallId(detailJson: string | null | undefined): string | null {
  const value = parseJsonObjectSafe(detailJson)?.toolCallId;
  return typeof value === 'string' && value !== '' ? value : null;
}

interface ToolApprovalMarkLike {
  mode?: unknown;
  approved?: unknown;
  reason?: unknown;
}

function parseDetailMark(detailJson: string | null | undefined): ToolApprovalMarkLike | null {
  const mark = parseJsonObjectSafe(detailJson)?.approvalMark;
  return mark != null && typeof mark === 'object' ? (mark as ToolApprovalMarkLike) : null;
}

function parseMetadataMark(metadata: string | null | undefined): ToolApprovalMarkLike | null {
  const mark = parseJsonObjectSafe(metadata)?.approvalMark;
  return mark != null && typeof mark === 'object' ? (mark as ToolApprovalMarkLike) : null;
}

/** 非 llm 审批标记的展示文案；Record 吃编译期穷尽：契约新增 mode 时这里漏配直接 tsc 报错。 */
const APPROVAL_MARK_LABELS: Record<Exclude<ToolApprovalMarkMode, 'llm'>, string> = {
  jev: '低风险放行',
  rule: '规则放行',
  yolo: '自动放行',
};

/** 审批标记紧凑串，与桌面 ToolCallCard 的徽标文案保持一致。 */
function approvalMarkLabel(mark: ToolApprovalMarkLike | null): string | null {
  if (mark == null) return null;
  if (mark.mode === 'llm') return mark.approved ? 'AI 已批准' : 'AI 已拒绝';
  const label = typeof mark.mode === 'string'
    ? APPROVAL_MARK_LABELS[mark.mode as Exclude<ToolApprovalMarkMode, 'llm'>]
    : undefined;
  return label ?? (mark.approved ? 'AI 已批准' : 'AI 已拒绝');
}

function parseChildSessionId(content: string | null | undefined): number | null {
  const node = parseJsonObjectSafe(content);
  const value = node?.child_session_id ?? node?.childSessionId;
  const id = value != null ? Number(value) : NaN;
  return Number.isFinite(id) && id > 0 ? id : null;
}

function taskLabel(argumentsJson: string | null): string | null {
  const task = parseJsonObjectSafe(argumentsJson)?.task;
  if (typeof task !== 'string' || task.trim() === '') return null;
  const text = task.replace(/\s+/g, ' ').trim();
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

/** 与 ws-streaming-event-listener 的错误启发式一致：meta 缺失时的兜底判定。 */
function heuristicStatus(content: string | null | undefined): string {
  if (content == null) return 'SUCCESS';
  try {
    const node = JSON.parse(content) as Record<string, unknown>;
    if ('error' in node) return 'ERROR';
    // completed=false：命令仍在运行，exit_code -1 是占位
    if (node.completed === false) return 'SUCCESS';
    if ('exit_code' in node && Number(node.exit_code) !== 0) return 'ERROR';
  } catch { /* ignore */ }
  return 'SUCCESS';
}

function extractTarget(toolName: string, argumentsJson: string | null): string | null {
  if (!toolName || !argumentsJson) return null;
  const node = parseJsonObjectSafe(argumentsJson);
  if (node == null) return null;
  switch (toolName.toLowerCase()) {
    case 'read_file':
    case 'write_file':
    case 'edit_file':
      return typeof node.path === 'string' ? node.path : null;
    case 'shell':
      return typeof node.command === 'string' ? node.command : null;
    case 'glob':
    case 'list':
      return typeof node.pattern === 'string' ? node.pattern : null;
    default:
      return null;
  }
}

function previewOf(content: string | null | undefined, max = 80): string {
  if (content == null) return '';
  let text = content;
  if (text.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isMultimodalContentParts(parsed)) {
        text = parsed
          .map((part) => (part.type === 'text' ? String(part.text ?? '') : ''))
          .join('');
      }
    } catch { /* 非 JSON 数组时按原文 */ }
  }
  // IM 来源（飞书 / 钉钉群聊）落库的是给模型看的段落包装，轨迹里只显示用户正文
  text = stripPromptSectionsForDisplay(text).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * 消息索引（buildTrace 用）：tool_call_id -> 声明它的助手消息
 * 与 tool_call_id -> 工具消息。只索引本组现存的 run 消息；同 id 多条时取第一条（先到先得）。
 */
function indexRunMessages(runInputs: RunInput[]): {
  declByCallId: Map<string, ToolDecl>;
  toolMessageByCallId: Map<string, Message>;
} {
  const declByCallId = new Map<string, ToolDecl>();
  const toolMessageByCallId = new Map<string, Message>();
  runInputs.forEach((input, runIndex) => {
    for (const message of input.messages) {
      if (message.role === 'ASSISTANT' && message.toolCalls != null) {
        for (const call of parseToolCalls(message.toolCalls)) {
          if (!declByCallId.has(call.id)) declByCallId.set(call.id, { runIndex, message, call });
        }
      } else if (message.role === 'TOOL' && message.toolCallId != null) {
        if (!toolMessageByCallId.has(message.toolCallId)) {
          toolMessageByCallId.set(message.toolCallId, message);
        }
      }
    }
  });
  return { declByCallId, toolMessageByCallId };
}

/** run 窗口按 [anchor.created_at, 上界) 半开；窗口互不相交，最多命中一个。 */
function findRunIndexByTime(runInputs: RunInput[], createdAt: string | null): number {
  if (createdAt == null) return -1;
  for (let i = 0; i < runInputs.length; i++) {
    const { anchor, upperCreatedAt } = runInputs[i];
    if (isBefore(createdAt, anchor.createdAt)) continue;
    if (upperCreatedAt != null && !isBefore(createdAt, upperCreatedAt)) continue;
    return i;
  }
  return -1;
}

/** DATETIME 字符串（yyyy-MM-dd HH:mm:ss）字典序即时间序。 */
function isBefore(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null || b == null) return false;
  return a < b;
}

/** 同秒也认：工具组挂轮的候选判定用。任一侧缺失（时钟不可比）时保守返回 false。 */
function notAfter(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null || b == null) return false;
  return a <= b;
}

function isAfter(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null || b == null) return false;
  return a > b;
}

function eqTs(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null || b == null) return false;
  return a === b;
}
