import type { FeishuPendingBindingMessage, MysqlFeishuPendingBindingRepository } from './pending-binding.repository.js';
import type { FeishuBindingRepository } from './binding.repository.js';
import { feishuUnionIdOf } from '../channel-bind/bind-flow.js';
import { PendingBindingRecoveryService } from '../channel-bind/pending-binding-recovery.js';
import { replayFeishuPendingMessage, type FeishuPendingReplayProcessor } from './pending-replay.js';

export interface FeishuPendingBindingRecoveryDeps {
  pendingBindingMessages: MysqlFeishuPendingBindingRepository;
  binding: FeishuBindingRepository;
  /** 入站处理器延迟解引用：装配顺序上它晚于本服务构造。 */
  getProcessor: () => FeishuPendingReplayProcessor | null;
}

/** 飞书待绑定消息的恢复/回收服务：与钉钉共用同一套 policy 与恢复编排。 */
export function createFeishuPendingBindingRecovery(
  deps: FeishuPendingBindingRecoveryDeps,
): PendingBindingRecoveryService<FeishuPendingBindingMessage> {
  return new PendingBindingRecoveryService<FeishuPendingBindingMessage>({
    channelLabel: '飞书',
    listForRecovery: (nowMs) => deps.pendingBindingMessages.listForRecovery(nowMs),
    claim: (state) => deps.pendingBindingMessages.claim(state),
    replay: async (row) => {
      const processor = deps.getProcessor();
      if (processor == null) throw new Error('飞书入站处理器未就绪');
      await replayFeishuPendingMessage(processor, row);
    },
    complete: (state) => deps.pendingBindingMessages.complete(state),
    release: (state) => deps.pendingBindingMessages.release(state),
    expireOverdue: (nowMs) => deps.pendingBindingMessages.expireOverdue(nowMs),
    deleteTerminalOlderThan: (cutoffMs) => deps.pendingBindingMessages.deleteTerminalOlderThan(cutoffMs),
    resolveSenderUserId: async (row) => {
      const unionId = feishuUnionIdOf(row);
      if (unionId == null) return null;
      return deps.binding.findUserIdByUnionId(unionId);
    },
    findReplayedMessageId: (row) => deps.pendingBindingMessages.findReplayedMessageId(row.state),
  }, { intervalMs: 10 * 60_000 });
}
