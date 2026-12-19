'use strict';

/**
 * --busy-mode 解析与组合校验（V244）：QUEUE / INTERRUPT 白名单、未传不下发、
 * NEW_SESSION 拒绝 INTERRUPT；update 未传触发方式时交由后端判定。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { collectFields, validate, assertBusyModeCompatible } = require('../lib/commands/signal-watcher');

test('busy-mode 白名单解析：未传不下发、大小写不敏感', () => {
  assert.equal(collectFields({}).busyMode, undefined);
  assert.equal(collectFields({ 'busy-mode': 'QUEUE' }).busyMode, 'QUEUE');
  assert.equal(collectFields({ 'busy-mode': 'interrupt' }).busyMode, 'INTERRUPT');
});

test('busy-mode 非法值本地拒绝', () => {
  assert.throws(() => collectFields({ 'busy-mode': 'BOGUS' }), /--busy-mode 必须是 QUEUE \/ INTERRUPT/);
});

test('显式 NEW_SESSION + INTERRUPT 本地拒绝；复用模式允许', () => {
  assert.throws(
    () => validate(collectFields({ 'trigger-mode': 'NEW_SESSION', 'busy-mode': 'INTERRUPT' }), { creating: false }),
    /--busy-mode INTERRUPT 不支持 NEW_SESSION 触发/,
  );
  const patch = validate(
    collectFields({ 'trigger-mode': 'REUSE_SESSION', 'busy-mode': 'INTERRUPT' }),
    { creating: false },
  );
  assert.equal(patch.busyMode, 'INTERRUPT');
});

test('create 默认回落 NEW_SESSION 时同样拒绝 INTERRUPT（含 MAO_SESSION_ID 回落 SPECIFIED 时允许）', () => {
  // create 在未显式传 trigger-mode 且无 MAO_SESSION_ID 时回落 NEW_SESSION，组合校验走同一函数
  assert.throws(() => assertBusyModeCompatible('NEW_SESSION', 'INTERRUPT'), /--busy-mode INTERRUPT 不支持 NEW_SESSION 触发/);
  assert.doesNotThrow(() => assertBusyModeCompatible('SPECIFIED_SESSION', 'INTERRUPT'));
  assert.doesNotThrow(() => assertBusyModeCompatible('NEW_SESSION', 'QUEUE'));
});

test('update 未传 trigger-mode 时只下发 busyMode，组合交后端判定', () => {
  const patch = validate(collectFields({ 'busy-mode': 'INTERRUPT' }), { creating: false });
  assert.equal(patch.busyMode, 'INTERRUPT');
  assert.equal(patch.triggerMode, undefined);
});

test('单传 --session-id 隐含 SPECIFIED_SESSION，允许 INTERRUPT', () => {
  const patch = validate(
    collectFields({ 'session-id': '42', 'busy-mode': 'INTERRUPT' }),
    { creating: false },
  );
  assert.equal(patch.triggerMode, 'SPECIFIED_SESSION');
  assert.equal(patch.busyMode, 'INTERRUPT');
});
