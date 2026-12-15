/**
 * 跨域共享的硬上限常量（无依赖模块：队列等域要复用 OpenRun 的正文上限，
 * 又不能反向依赖 openapi 域）。
 */

/** 开放触发/哨兵触发单条消息正文上限（技术方案 2026-10-29 §5.3，按 UTF-16 码元计）。 */
export const OPEN_RUN_MESSAGE_MAX_LENGTH = 32000;
