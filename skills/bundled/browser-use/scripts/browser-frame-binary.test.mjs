/**
 * browser-frame-binary 单测（node --test 直载，零依赖）：字节向量、往返、边界值。
 * 向量与 contracts ws.ts §5 注释同款——改任一侧必须三处同步（contracts / 本文件 / 后端 spec）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_FRAME_BINARY_HEADER_SIZE, encodeBrowserFrameBinary, decodeBrowserFrameBinary } from './browser-frame-binary.mjs';

test('测试向量逐字节对齐（seq=7 sid=42 jpeg=[FF D8]）', () => {
  const buf = encodeBrowserFrameBinary(7, 42, Uint8Array.from([0xff, 0xd8]));
  assert.equal(buf.length, 14);
  assert.deepEqual([...buf.subarray(0, 12)], [
    0x00, 0x00, 0x00, 0x07, // seq=7
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x2a, // sessionId=42
  ]);
  assert.deepEqual([...buf.subarray(12)], [0xff, 0xd8]);
});

test('编解码往返（含 0 字节 jpeg 合法）', () => {
  const jpeg = Uint8Array.from([1, 2, 3, 4, 5]);
  const decoded = decodeBrowserFrameBinary(encodeBrowserFrameBinary(12345, 67890, jpeg));
  assert.equal(decoded.seq, 12345);
  assert.equal(decoded.sessionId, 67890);
  assert.deepEqual([...decoded.jpeg], [...jpeg]);

  const empty = decodeBrowserFrameBinary(encodeBrowserFrameBinary(1, 2, new Uint8Array(0)));
  assert.equal(empty.jpeg.length, 0);
  assert.equal(empty.jpeg.length, encodeBrowserFrameBinary(1, 2, new Uint8Array(0)).length - BROWSER_FRAME_BINARY_HEADER_SIZE);
});

test('边界值：seq 0 与 0xFFFFFFFF；sessionId 超 u32（BIGINT 域）', () => {
  for (const seq of [0, 0xffffffff]) {
    const decoded = decodeBrowserFrameBinary(encodeBrowserFrameBinary(seq, 1, new Uint8Array([9])));
    assert.equal(decoded.seq, seq);
  }
  const bigSid = 2 ** 33 + 5;
  const decoded = decodeBrowserFrameBinary(encodeBrowserFrameBinary(1, bigSid, new Uint8Array([9])));
  assert.equal(decoded.sessionId, bigSid);
});

test('畸形输入：短帧 / 空 Buffer 返回 null 不抛', () => {
  assert.equal(decodeBrowserFrameBinary(Buffer.alloc(0)), null);
  assert.equal(decodeBrowserFrameBinary(Buffer.alloc(4)), null);
  assert.equal(decodeBrowserFrameBinary(Buffer.alloc(11)), null);
  assert.equal(decodeBrowserFrameBinary(null), null);
});
