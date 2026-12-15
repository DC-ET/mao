import type { ChatMessage } from '../llm/chat-request.js';
import { TokenEstimator } from './token-estimator.js';

export class PersistedChatMessage {
  constructor(
    readonly messageId: number,
    persistedContentSnapshot: string,
    readonly chatMessage: ChatMessage,
  ) {
    this.#snapshot = persistedContentSnapshot;
  }

  // 仅供压缩边界 CAS；禁止随历史快照 JSON 序列化存量工具原文。
  readonly #snapshot: string;
  get persistedContentSnapshot(): string { return this.#snapshot; }

  static from(messageId: number, chatMessage: ChatMessage, snapshot?: string): PersistedChatMessage {
    return new PersistedChatMessage(
      messageId,
      snapshot ?? TokenEstimator.contentToString(chatMessage.content),
      chatMessage,
    );
  }
}
