/**
 * browser-frame-binary —— 浏览器直播二进制帧编解码（方案 2026-11-28 §5）。
 *
 * 独立成文件的原因：host.mjs 模块级有副作用（parseArgs / mkdirSync / 定时器）不可直载；
 * 本模块零依赖、可被 node --test 直载，后端 spec 也直接 import 它与 @mao/contracts 的
 * 解码器对拍（字节向量锁死，防两份实现漂移——契约注释里同一组向量）。
 *
 * 布局（与 contracts ws.ts §5 一致）：
 *   [u32 seq 大端][u64 sessionId 大端][jpeg 原始字节 ≤2 MiB]，总长 12 + jpeg.length。
 *   测试向量：seq=7、sessionId=42、jpeg=[0xFF,0xD8]
 *   → 前 12 字节恰为 00 00 00 07 00 00 00 00 00 00 00 2A。
 */

export const BROWSER_FRAME_BINARY_HEADER_SIZE = 12;

/** 编码直播二进制帧。jpeg 接受 Buffer / Uint8Array 视图，返回新 Buffer。 */
export function encodeBrowserFrameBinary(seq, sessionId, jpeg) {
  const out = Buffer.alloc(BROWSER_FRAME_BINARY_HEADER_SIZE + jpeg.length);
  out.writeUInt32BE(seq >>> 0, 0);
  out.writeBigUInt64BE(BigInt(sessionId), 4);
  const view = Buffer.isBuffer(jpeg)
    ? jpeg
    : Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  view.copy(out, BROWSER_FRAME_BINARY_HEADER_SIZE);
  return out;
}

/** 解码直播二进制帧；长度 < 头长返回 null 不抛（调用方在 WS message 回调里）。jpeg 为输入的子视图。 */
export function decodeBrowserFrameBinary(raw) {
  if (!raw || raw.length < BROWSER_FRAME_BINARY_HEADER_SIZE) return null;
  return {
    seq: raw.readUInt32BE(0),
    sessionId: Number(raw.readBigUInt64BE(4)),
    jpeg: raw.subarray(BROWSER_FRAME_BINARY_HEADER_SIZE),
  };
}
