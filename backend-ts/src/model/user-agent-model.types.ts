/** 用户 × Agent 级模型偏好（技术方案 2026-12-15）。 */
export type { UserAgentModelItemVO, UserAgentModelListVO } from '@mao/contracts';

export interface UserAgentModelPreference {
  id?: number;
  userId: number;
  agentId: number;
  modelId: number;
  createdAt?: string | null;
  updatedAt?: string | null;
}
