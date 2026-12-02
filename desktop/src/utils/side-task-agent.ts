/**
 * 边路任务详情补拉回来时，能不能把服务端智能体写回列表。
 *
 * 列表上已经是另一个 id：请求在途时用户换过智能体，迟到的详情不能盖回去。
 * 列表上没有绑定（整表替换把 agentId 丢掉了）：详情仍是这份绑定的权威来源，要写回。
 * 列表上的 id 与详情一致：补上名称。
 */
export function shouldApplyFetchedSideTaskAgent(
  agentNow: string | undefined,
  incomingAgentId: string,
): boolean {
  if (agentNow == null || agentNow === '') return true
  return agentNow === incomingAgentId
}
