// 【2026-12-26 逻辑 BUG 评审回归用例】见 docs/code-review/2026-12-26-verified-logic-bugs.md
// 缺陷已修复，原 it.fails / todo 锚点已转正为普通回归用例。
'use strict';

/**
 * 审计复现（2026-12-26）：mao-cli `lib/http.js` 的 `--timeout-ms` 只覆盖到响应头。
 * `request()` 在 `fetch()` 返回后立刻 `finally { clearTimeout(timer) }`，随后的
 * `response.text()` / `arrayBuffer()` 没有任何超时 —— 服务端/反代发完响应头后 body
 * 永久 stall（或持续 trickle）时命令永不返回。
 *
 * 预期依据：lib/cli.js GLOBAL_HELP「--timeout-ms <n> 请求超时毫秒，默认 30000」；
 * 同仓基线 agent-cli/src/rest/rest-client.ts（2026-11-19 BUG-3 修复后：signal 同时覆盖
 * body 读取，注释「服务端挂死或持续 trickle body 时……整轮任务/收尾卡死」）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { request } = require('../lib/http');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** handler(req, res) 决定怎么响应；连接全程由 closeAllConnections 兜底回收。 */
function startServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => {
          server.closeAllConnections();
          server.close(() => done());
        }),
      });
    });
  });
}

async function settleWithin(promise, ms) {
  return Promise.race([
    promise.then(
      () => 'resolved',
      (e) => `rejected: ${e && e.message}`,
    ),
    sleep(ms).then(() => 'pending'),
  ]);
}

test('对照：服务端连响应头都不发时，--timeout-ms 生效并报「请求超时」', async () => {
  const { baseUrl, close } = await startServer(() => { /* 永不响应 */ });
  try {
    const outcome = await settleWithin(
      request({ baseUrl, path: '/v1/ping', method: 'GET', timeoutMs: 150, auth: false }),
      2_000,
    );
    assert.match(outcome, /请求超时/);
  } finally {
    await close();
  }
});

test('服务端发完响应头后 body 永久 stall：--timeout-ms 同样应生效并报「请求超时」', async () => {
  const { baseUrl, close } = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.flushHeaders(); // 响应头已到，body 永不结束
  });
  try {
    const outcome = await settleWithin(
      request({ baseUrl, path: '/v1/ping', method: 'GET', timeoutMs: 150, auth: false }),
      2_000,
    );
    assert.match(outcome, /请求超时/, `timeoutMs=150，2s 后仍为：${outcome}`);
  } finally {
    await close();
  }
});

test('下载路径（expectBinary：arrayBuffer）同样只覆盖到响应头', async () => {
  const { baseUrl, close } = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.flushHeaders();
  });
  try {
    const outcome = await settleWithin(
      request({ baseUrl, path: '/v1/file', method: 'GET', timeoutMs: 150, auth: false, expectBinary: true }),
      2_000,
    );
    assert.match(outcome, /请求超时/, `timeoutMs=150，2s 后仍为：${outcome}`);
  } finally {
    await close();
  }
});
