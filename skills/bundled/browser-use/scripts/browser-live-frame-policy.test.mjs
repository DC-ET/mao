import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_FRAME_BYTES, isFramePayloadAllowed, maxFrameBase64Length } from './browser-live-frame-policy.mjs';

test('帧策略：2 MiB JPEG 对应精确 base64 长度', () => {
  assert.equal(MAX_FRAME_BYTES, 2 * 1024 * 1024);
  assert.equal(maxFrameBase64Length(), Math.ceil(MAX_FRAME_BYTES / 3) * 4);
  assert.equal(maxFrameBase64Length(), 2_796_204);
});

test('帧策略：旧 512 KiB 以上、新上限以内的帧可接受；越界拒绝', () => {
  assert.equal(isFramePayloadAllowed('A'.repeat(683_001)), true);
  assert.equal(isFramePayloadAllowed('A'.repeat(maxFrameBase64Length())), true);
  assert.equal(isFramePayloadAllowed('A'.repeat(maxFrameBase64Length() + 1)), false);
  assert.equal(isFramePayloadAllowed(''), false);
  assert.equal(isFramePayloadAllowed(null), false);
});
