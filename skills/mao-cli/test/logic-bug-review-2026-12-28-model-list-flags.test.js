'use strict';

/**
 * 2026-12-28 逻辑评审回归用例（mao model list 筛选开关）：
 * HELP 把 --supports-vision / --is-default 写成裸开关，
 * list handler 原先用 getNumber 取值：裸 flag 解析为 true 时 getNumber 返回 undefined，
 * query 字段被静默丢弃；修复后改用 getBool01，裸开关与 0/1 均生效。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const model = require('../lib/commands/model');

async function captureListUrl(flags) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ code: 0, data: [], message: 'ok' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    await model.handle({
      subcommand: 'list',
      flags,
      globals: { baseUrl: `http://127.0.0.1:${port}`, token: 't', timeoutMs: 2000, json: true },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return seen[0];
}

// 2026-12-28 已修复：裸开关与显式 0/1 均生效，保留为回归用例。
test('model list --supports-vision 裸开关应发出 supportsVision=1 筛选', async () => {
  const url = await captureListUrl({ 'supports-vision': true });
  assert.match(url, /supportsVision=1/);
});

test('model list --is-default 裸开关应发出 isDefault=1 筛选', async () => {
  const url = await captureListUrl({ 'is-default': true });
  assert.match(url, /isDefault=1/);
});

test('对照：显式传 --supports-vision 1 才会生效（现状）', async () => {
  const url = await captureListUrl({ 'supports-vision': '1' });
  assert.match(url, /supportsVision=1/);
});
