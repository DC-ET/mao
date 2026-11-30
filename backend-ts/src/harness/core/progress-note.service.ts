import type { ChatRequest, LlmAdapter, LlmModelConfig } from '../llm/chat-request.js';
import type { AgentEventListener, ProgressNote } from './agent-event-listener.js';
import type { ActivityService } from '../../session/activity.service.js';
import { LLM_CALL_SCENES, LlmCallContext } from '../../usage/llm-call-context.js';
import { AtomicBoolean } from '../atomic-boolean.js';
import { harnessLog } from '../log.js';
import { buildProgressNotePrompt, buildProgressNoteRequest, cleanProgressNote, PROGRESS_NOTE_TIMEOUT_MS } from './progress-note.js';

/**
 * 执行进展播报旁路服务（技术方案 2026-11-30 §3.3）。
 *
 * 即发即忘：由 agent-loop 在工具轮收尾、压缩块之后 `void` 调用，主循环不等。
 * 全程 try/catch，任何失败只记 warn，绝不向上抛——旁路调用不能影响主循环
 * （与 afterStream 的 unhandledRejection 教训同规：agent-loop.ts:272-280）。
 *
 * 流水：快照请求 → sideRequest（沿用主请求全部参数，只改 stream:false 并在尾部追加
 * synthetic user）→ scene 记账的非流式 chat → 45s 超时 + 会话取消双重中止 → 清洗 →
 * 落 session_activity → 通知 listener。播报文本只走 listener 旁路出口，不进
 * context.messages、不进消息表。
 *
 * 返回本次实际展示的播报文本（未展示时 null）：调用方据此记录「上次播报」，供下一条
 * 播报生成增量 prompt。
 */
export class ProgressNoteService {
  constructor(
    private readonly llmAdapter: LlmAdapter,
    private readonly activityService: ActivityService | null,
  ) {}

  async generate(input: {
    sessionId: number | null;
    /** 触发点同步捕获的快照（主请求或压缩后前缀）；调用方保证非空。 */
    request: ChatRequest;
    modelConfig: LlmModelConfig;
    listener: AgentEventListener;
    round: number;
    /** 触发轮 assistant 消息 id（取不到时为 null：仅实时展示，不进历史）。 */
    anchorMsgId: number | null;
    /** 会话级取消标志；为 null 时仅受 45s 超时约束。 */
    cancelFlag: { get(): boolean } | null;
    userId?: number | null;
    agentId?: number | null;
    /** 上一次成功展示的播报文本；为空表示本次执行的第一条播报（整体概述）。 */
    previousNote?: string | null;
    /** 上次播报所处轮次，仅用于增量 prompt 的区间定位。 */
    previousRound?: number | null;
    /** 本次播报覆盖的起始轮次（上次播报之后的第一轮）。 */
    roundFrom?: number | null;
    /** 本次播报覆盖的结束轮次（触发轮）。 */
    roundTo?: number | null;
  }): Promise<string | null> {
    const {
      sessionId, request, modelConfig, listener, round, anchorMsgId, cancelFlag, userId, agentId,
      previousNote, previousRound, roundFrom, roundTo,
    } = input;
    try {
      const sideRequest = buildProgressNoteRequest(
        request,
        buildProgressNotePrompt({ previousNote, previousRound, roundFrom, roundTo }),
      );

      // 超时只用本地标志，绝不置会话 cancelFlag——那会顺带取消主执行。
      // 会话取消经合成标志透传：任一路径为真即中止旁路调用。
      const timeoutFlag = new AtomicBoolean(false);
      const effectiveCancel: { get(): boolean } = {
        get: () => (cancelFlag?.get() ?? false) || timeoutFlag.get(),
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timeoutFlag.set(true);
          reject(new Error('progress note timeout'));
        }, PROGRESS_NOTE_TIMEOUT_MS);
      });

      let raw: string | null = null;
      try {
        const response = await Promise.race([
          LlmCallContext.runAsync({
            scene: LLM_CALL_SCENES.SESSION_PROGRESS,
            userId: userId ?? null,
            sessionId,
            agentId: agentId ?? null,
          }, () => this.llmAdapter.chat(sideRequest, modelConfig, effectiveCancel)),
          timeout,
        ]);
        raw = extractText(response?.choices?.[0]?.message?.content);
      } finally {
        if (timer) clearTimeout(timer);
      }

      // 清洗后为空 → 直接返回（不落库、不通知；上限计数在 takeAction 触发时已记，
      // 空结果同样占额度——限额针对 LLM 调用次数而非展示条数）。
      const text = cleanProgressNote(raw);
      if (text == null) return null;

      // 落库先于通知：保证实时事件携带 id。落库失败只记 warn 并继续（id=null，该条仅实时可见）。
      let activityId: number | null = null;
      if (sessionId != null && this.activityService != null) {
        try {
          const saved = await this.activityService.recordProgressNote(sessionId, text, anchorMsgId, round);
          activityId = saved.id;
        } catch (e) {
          harnessLog('warn', `Progress note persist failed for session ${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      // 调用前再查一次取消：取消则丢弃（已落库的行保留——它如实记录了当时的进展，
      // 历史渲染按锚点定位，无害）。
      if (effectiveCancel.get()) return null;

      const note: ProgressNote = { id: activityId, text, round, anchorMsgId };
      listener.onProgressNote?.(note);
      // 只有真正展示出去才回传给调用方作为「上次播报」——空结果/取消/异常都不该
      // 让下一条播报误以为这段进展已经说过了。
      return text;
    } catch (e) {
      harnessLog('warn', `Progress note generation failed for session ${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }
}

/** 取非流式响应的文本：字符串原样；ContentPart 数组拼接 text 段；其余 null。 */
function extractText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => {
        if (part != null && typeof part === 'object') {
          const text = (part as { text?: unknown }).text;
          return typeof text === 'string' ? text : '';
        }
        return '';
      })
      .join('');
    return joined === '' ? null : joined;
  }
  return null;
}
