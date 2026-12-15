import type { Session } from '../../domain/types.js';

export type RuntimeIdentityMode = 'execution' | 'owner';

/**
 * 运行身份统一口径（技术方案 2026-11-04 §5.2）：
 * - execution（默认）：跟随本轮执行用户（群聊为实际发言者）；
 * - owner：恒为会话归属用户（应急回退）。
 *
 * Harness 与通道模型偏好解析共用此实现，禁止各侧复制分叉逻辑。
 */
export function resolveRuntimeUserId(
  session: Pick<Session, 'userId'>,
  executionUserId: number | null | undefined,
  mode: RuntimeIdentityMode = 'execution',
): number | null {
  return mode === 'execution'
    ? (executionUserId ?? session.userId ?? null)
    : (session.userId ?? null);
}
