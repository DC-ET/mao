'use strict';

/**
 * model 命令单测：--model-type 本地白名单与 list-active 类型参数（node --test 直载，零依赖）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const model = require('../lib/commands/model');

function runModel(subcommand, flags = {}) {
  return model.handle({
    subcommand,
    flags,
    globals: { baseUrl: 'http://127.0.0.1:1', token: 't', timeoutMs: 1000, json: true },
  });
}

test('create/update 的 --model-type 白名单包含 decision，非法值报错提示包含 decision', async () => {
  for (const subcommand of ['create', 'update']) {
    const flags = subcommand === 'update' ? { id: 1, 'model-type': 'foo' } : { 'model-type': 'foo' };
    await assert.rejects(
      () => runModel(subcommand, flags),
      (err) => err.message.includes('decision'),
    );
  }
});

test('list-active 的 --model-type 只允许 text / decision', async () => {
  await assert.rejects(
    () => runModel('list-active', { 'model-type': 'image' }),
    /text 或 decision/,
  );
});

test('list-active 默认请求 modelType=text，decision 请求 modelType=decision', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ code: 0, data: [], message: 'ok' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const globals = { baseUrl: `http://127.0.0.1:${port}`, token: 't', timeoutMs: 2000, json: true };
  try {
    await model.handle({ subcommand: 'list-active', flags: {}, globals });
    await model.handle({ subcommand: 'list-active', flags: { 'model-type': 'decision' }, globals });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.deepEqual(seen, [
    '/api/v1/models/active?modelType=text',
    '/api/v1/models/active?modelType=decision',
  ]);
});

test('help 文案已同步 decision 且不再包含 jev', () => {
  const bin = path.join(__dirname, '..', 'bin', 'mao-cli.js');
  const modelHelp = execFileSync(process.execPath, [bin, 'model', '--help'], { encoding: 'utf8' });
  assert.match(modelHelp, /decision/);
  assert.doesNotMatch(modelHelp, /jev/i);

  const settingsHelp = execFileSync(process.execPath, [bin, 'settings', 'test', '--help'], { encoding: 'utf8' });
  assert.match(settingsHelp, /decision/);
  assert.doesNotMatch(settingsHelp, /jev/i);
});
