import { AsyncLocalStorage } from 'node:async_hooks';

/** 仅 wait_subagents 派发期间有效。旁路传递真实领取键，不改工具协议，不从模型可见的 JSON 猜 ID。 */
export const waitResultReceipt = new AsyncLocalStorage<(content: string, executionIds: string[]) => void>();
