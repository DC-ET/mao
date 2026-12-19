'use strict';

/**
 * --auto-pause-threshold 三态解析（V243）：off=显式关闭（null）、1~100 整数=开启、
 * 未传=不下发（编辑沿用库值）；非法值本地拒绝。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { collectFields, validate } = require('../lib/commands/signal-watcher');

test('auto-pause-threshold 三态解析', () => {
  // 未传：不下发
  assert.equal(collectFields({}).autoPauseThreshold, undefined);
  // off：显式关闭
  assert.equal(collectFields({ 'auto-pause-threshold': 'off' }).autoPauseThreshold, null);
  assert.equal(collectFields({ 'auto-pause-threshold': 'OFF' }).autoPauseThreshold, null);
  // 整数开启
  assert.equal(collectFields({ 'auto-pause-threshold': '5' }).autoPauseThreshold, 5);
});

test('auto-pause-threshold 非法值本地拒绝', () => {
  assert.throws(() => validate(collectFields({ 'auto-pause-threshold': '0' }), { creating: true }), /1~100/);
  assert.throws(() => validate(collectFields({ 'auto-pause-threshold': '101' }), { creating: true }), /1~100/);
  assert.throws(() => validate(collectFields({ 'auto-pause-threshold': 'abc' }), { creating: true }), /1~100/);
});

test('合法阈值通过 validate（补齐 create 必填项）', () => {
  const fields = collectFields({
    name: 'w', 'agent-id': '3', url: 'https://example.com/api',
    'prompt-template': 'p {diff}', interval: '15',
    'auto-pause-threshold': '100',
  });
  const patch = validate(fields, { creating: true });
  assert.equal(patch.autoPauseThreshold, 100);
});
