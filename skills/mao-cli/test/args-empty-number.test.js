'use strict';

/**
 * 2026-12-10 逻辑审查回归：数字选项把空串 / 纯空白解析成 0（BUG-6）。
 *
 * shell 里 `--id="$EMPTY"`（变量未设置）、`--timeout-ms=` 内联空值都很常见，
 * Number('') === 0 会把「缺少必填参数」静默变成带 0 请求后端；`--timeout-ms=`
 * 空值还会让 http 层 setTimeout(0) 请求立即 abort。修复口径：空串 / 纯空白按
 * 「未提供」处理（对齐同文件 getNumber 的空串先例）；合法 `0`（数字 0 与非空 "0"）
 * 不受影响。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { optionalNumber, requireNumber } = require('../lib/args');

test('空串/纯空白数字选项应视为未提供，必填数字参数应报缺参', () => {
  for (const value of ['', '   ']) {
    assert.equal(
      optionalNumber({ 'timeout-ms': value }, 'timeout-ms'),
      undefined,
      `optionalNumber(${JSON.stringify(value)}) 应返回 undefined`,
    );

    assert.throws(
      () => requireNumber({ id: value }, 'id', '会话 ID'),
      /缺少必填参数/,
      `requireNumber(${JSON.stringify(value)}) 应报缺少必填参数`,
    );
  }
});

test('合法 0 与非空 "0" 不被当成缺失', () => {
  assert.equal(optionalNumber({ id: 0 }, 'id'), 0);
  assert.equal(optionalNumber({ id: '0' }, 'id'), 0);
  assert.equal(optionalNumber({ id: ' 0 ' }, 'id'), 0);
  assert.equal(requireNumber({ id: '0' }, 'id', '会话 ID'), 0);
});

test('非数字文本仍报「必须是数字」', () => {
  assert.throws(() => optionalNumber({ id: 'abc' }, 'id'), /必须是数字/);
});
