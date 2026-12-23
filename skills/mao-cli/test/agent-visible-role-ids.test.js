'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const agent = require('../lib/commands/agent');

function runAgent(subcommand, flags = {}) {
  return agent.handle({
    subcommand,
    flags,
    globals: { baseUrl: 'http://127.0.0.1:1', token: 't', timeoutMs: 200, json: true },
  });
}

test('--visible-role-ids 逗号空段或仅逗号视为非法', async () => {
  for (const value of [',', '3,', ',4', '3,,4']) {
    await assert.rejects(
      () => runAgent('create', { name: 'a', 'system-prompt': 'p', 'visible-role-ids': value }),
      /非法 id/,
    );
  }
});

test('--visible-role-ids 无值时报错，空字符串表示清空', async () => {
  await assert.rejects(
    () => runAgent('update', { id: 1, 'visible-role-ids': true }),
    /需要角色 id 列表/,
  );
  await assert.rejects(
    () => runAgent('update', { id: 1, 'visible-role-ids': '' }),
    (err) => !String(err.message).includes('非法 id') && !String(err.message).includes('需要角色 id 列表'),
  );
});
