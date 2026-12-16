import type { JevCallRecorder } from '../harness/tool/jev-risk-assessor.js';
import { harnessLog } from '../harness/log.js';
import { LlmCallContext, LLM_CALL_SCENES } from './llm-call-context.js';
import type { LlmCallService } from './llm-call.service.js';

/**
 * Jev 前置决策调用流水适配器：与图片生成 recorder 同口径——Jev 直连 Decisions API、
 * 不经 LlmAdapter，因此 user/session/agent 必须显式包 LlmCallContext，record 才能取到。
 *
 * 上游 usage.cost 存在时按实际美元成本落 cost_micros；未返回成本时显式 0（旁路决策接口
 * 不走 llm_model 价格兜底），避免 NULL 被当成「未配价模型」噪音。记账失败只告警，不影响
 * Jev 失败后降级审批 LLM 的主链路。
 */
export function createJevCallRecorder(llmCallService: LlmCallService): JevCallRecorder {
  return createSceneCallRecorder(llmCallService, LLM_CALL_SCENES.JEV_PREFILTER);
}

/**
 * 云端审批记账适配器（2026-12-16 技术方案 §5.2）：运行时评分记 CLOUD_TOOL_APPROVAL。
 * 与 JEV_PREFILTER 复用同一入参结构与落库口径，仅场景值不同——用量统计按场景区分，
 * 但两者都是「真实发起的 Jev 决策请求」。
 */
export function createCloudApprovalCallRecorder(llmCallService: LlmCallService): JevCallRecorder {
  return createSceneCallRecorder(llmCallService, LLM_CALL_SCENES.CLOUD_TOOL_APPROVAL);
}

function createSceneCallRecorder(llmCallService: LlmCallService, scene: string): JevCallRecorder {
  return {
    async record(input) {
      try {
        await LlmCallContext.runAsync({
          scene,
          userId: input.userId,
          sessionId: input.sessionId,
          agentId: input.agentId ?? null,
        }, async () => {
          await llmCallService.record({
            modelConfig: {
              id: input.modelId ?? undefined,
              name: input.configuredModel ?? null,
              provider: null,
              // Jev 直连 Decisions API，协议归 'jev-decisions'：NULL 会在协议分布聚合里
              // 归 'unknown' 显示成「未知」（与场景分布的 Jev 行对不上号）。
              apiProtocol: 'jev-decisions',
              modelId: input.responseModel ?? input.configuredModel ?? '',
            },
            stream: false,
            usage: input.usage,
            success: input.success,
            errorMessage: input.errorMessage ?? null,
            durationMs: input.durationMs,
            costMicros: input.costMicros ?? 0,
          });
        });
      } catch (e) {
        harnessLog('warn', 'JevCallRecorder failed', (e as Error).message);
      }
    },
  };
}
