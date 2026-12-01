import type { BrowserFrameBinary } from '@mao/contracts';

/**
 * 直播二进制帧解码（方案 2026-11-28 §5）——后端运行时本地实现。
 *
 * 为什么不直接 import contracts 的解码函数：contracts 是 TS 源包（types-only 消费），
 * 生产后端跑 `node dist/main.js`，require('@mao/contracts') 无可加载的 JS 入口——
 * 值导入会在运行期 ERR_PACKAGE_PATH_NOT_EXPORTED。后端只在此处需要运行时解码，
 * 故与 contracts / sidecar（browser-frame-binary.mjs）各持一份等价实现；
 * browser-frame-binary.spec.ts 以同一组测试向量 + 字节等值断言对拍三方实现防漂移
 * （改任一侧必须三处同步：contracts ws.ts §5 / 本文件 / sidecar browser-frame-binary.mjs）。
 *
 * 布局：[u32 seq 大端][u64 sessionId 大端][jpeg 原始字节 ≤2 MiB]，总长 12 + jpeg.length。
 */

export const BROWSER_FRAME_BINARY_HEADER_SIZE = 12;

/** 解码直播二进制帧；长度 < 头长返回 null 不抛（调用方在 WS message 回调里）。jpeg 为输入子视图。 */
export function decodeBrowserFrameBinary(raw: Buffer): BrowserFrameBinary | null {
  if (!Buffer.isBuffer(raw) || raw.length < BROWSER_FRAME_BINARY_HEADER_SIZE) return null;
  return {
    seq: raw.readUInt32BE(0),
    sessionId: Number(raw.readBigUInt64BE(4)),
    jpeg: raw.subarray(BROWSER_FRAME_BINARY_HEADER_SIZE),
  };
}
