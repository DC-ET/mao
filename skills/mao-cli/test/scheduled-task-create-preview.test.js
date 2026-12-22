'use strict';

/**
 * scheduled-task create / preview 参数组装（POST /scheduled-tasks 与 cron-preview）：
 * 必填、--session-id current 读取 MAO_SESSION_ID、可靠性范围与归一化、不传不下发。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { buildCreateBody, buildPreviewBody } = require('../lib/commands/scheduled-task');

const BASE = {
  'session-id': '12',
  name: '每日汇总',
  prompt: '汇总昨天的销售数据',
  'cron-expression': '0 0 9 * * ?',
};

test('buildCreateBody: 必填齐全时组装最小请求体', () => {
  const body = buildCreateBody({ ...BASE });
  assert.deepEqual(body, {
    sessionId: 12,
    name: '每日汇总',
    prompt: '汇总昨天的销售数据',
    cronExpression: '0 0 9 * * ?',
  });
});

test('buildCreateBody: 缺 --session-id / --name / --prompt / --cron-expression 本地报错', () => {
  assert.throws(() => buildCreateBody({ ...BASE, 'session-id': undefined }), /缺少必填参数 --session-id/);
  assert.throws(() => buildCreateBody({ ...BASE, name: undefined }), /缺少必填参数 --name/);
  assert.throws(() => buildCreateBody({ ...BASE, prompt: undefined }), /缺少必填参数 --prompt/);
  assert.throws(() => buildCreateBody({ ...BASE, 'cron-expression': undefined }), /缺少必填参数 --cron-expression/);
  assert.throws(() => buildCreateBody({ ...BASE, name: '   ' }), /缺少必填参数 --name/);
});

test('buildCreateBody: --session-id current 读取 MAO_SESSION_ID，缺失时报错', () => {
  const prev = process.env.MAO_SESSION_ID;
  try {
    process.env.MAO_SESSION_ID = '88';
    assert.equal(buildCreateBody({ ...BASE, 'session-id': 'current' }).sessionId, 88);
    delete process.env.MAO_SESSION_ID;
    assert.throws(
      () => buildCreateBody({ ...BASE, 'session-id': 'current' }),
      /MAO_SESSION_ID/,
    );
  } finally {
    if (prev === undefined) delete process.env.MAO_SESSION_ID;
    else process.env.MAO_SESSION_ID = prev;
  }
});

test('buildCreateBody: --session-id 非法值本地报错', () => {
  assert.throws(() => buildCreateBody({ ...BASE, 'session-id': '0' }), /必须是正整数/);
  assert.throws(() => buildCreateBody({ ...BASE, 'session-id': '1.5' }), /必须是正整数/);
  assert.throws(() => buildCreateBody({ ...BASE, 'session-id': 'abc' }), /必须是正整数/);
});

test('buildCreateBody: --once 支持 true/false/1/0，非法值报错，不传不下发', () => {
  assert.equal(buildCreateBody({ ...BASE, once: 'true' }).once, true);
  assert.equal(buildCreateBody({ ...BASE, once: '1' }).once, true);
  assert.equal(buildCreateBody({ ...BASE, once: 'false' }).once, false);
  assert.equal(buildCreateBody({ ...BASE, once: '0' }).once, false);
  assert.equal('once' in buildCreateBody({ ...BASE }), false);
  assert.throws(() => buildCreateBody({ ...BASE, once: 'yes' }), /--once 必须是 true\/false/);
});

test('buildCreateBody: 可靠性字段范围校验与 missed-policy 归一化', () => {
  const full = buildCreateBody({
    ...BASE,
    'retry-max': '5',
    'retry-interval-minutes': '60',
    'missed-policy': 'skip',
  });
  assert.equal(full.retryMax, 5);
  assert.equal(full.retryIntervalMinutes, 60);
  assert.equal(full.missedPolicy, 'SKIP');

  const zero = buildCreateBody({ ...BASE, 'retry-max': '0', 'retry-interval-minutes': '1' });
  assert.equal(zero.retryMax, 0);
  assert.equal(zero.retryIntervalMinutes, 1);

  assert.throws(() => buildCreateBody({ ...BASE, 'retry-max': '6' }), /--retry-max 必须是 0 到 5 的整数/);
  assert.throws(() => buildCreateBody({ ...BASE, 'retry-max': '-1' }), /--retry-max 必须是 0 到 5 的整数/);
  assert.throws(() => buildCreateBody({ ...BASE, 'retry-max': '1.5' }), /--retry-max 必须是 0 到 5 的整数/);
  assert.throws(() => buildCreateBody({ ...BASE, 'retry-interval-minutes': '0' }), /--retry-interval-minutes 必须是 1 到 60 的整数/);
  assert.throws(() => buildCreateBody({ ...BASE, 'retry-interval-minutes': '61' }), /--retry-interval-minutes 必须是 1 到 60 的整数/);
  assert.throws(() => buildCreateBody({ ...BASE, 'missed-policy': 'RUN' }), /--missed-policy 必须是 RUN_ONCE 或 SKIP/);

  const minimal = buildCreateBody({ ...BASE });
  assert.equal('retryMax' in minimal, false);
  assert.equal('retryIntervalMinutes' in minimal, false);
  assert.equal('missedPolicy' in minimal, false);
});

test('buildPreviewBody: --expression 必填，--count 不传不下发', () => {
  assert.deepEqual(buildPreviewBody({ expression: '0 0 9 * * ?' }), { expression: '0 0 9 * * ?' });
  assert.throws(() => buildPreviewBody({}), /缺少必填参数 --expression/);
  assert.throws(() => buildPreviewBody({ expression: '  ' }), /缺少必填参数 --expression/);
});

test('buildPreviewBody: --count 边界 1 / 10 通过，越界与小数报错', () => {
  assert.deepEqual(buildPreviewBody({ expression: '0 0 9 * * ?', count: '1' }), { expression: '0 0 9 * * ?', count: 1 });
  assert.deepEqual(buildPreviewBody({ expression: '0 0 9 * * ?', count: '10' }), { expression: '0 0 9 * * ?', count: 10 });
  assert.throws(() => buildPreviewBody({ expression: '0 0 9 * * ?', count: '0' }), /--count 必须是 1 到 10 的整数/);
  assert.throws(() => buildPreviewBody({ expression: '0 0 9 * * ?', count: '11' }), /--count 必须是 1 到 10 的整数/);
  assert.throws(() => buildPreviewBody({ expression: '0 0 9 * * ?', count: '1.5' }), /--count 必须是 1 到 10 的整数/);
});
