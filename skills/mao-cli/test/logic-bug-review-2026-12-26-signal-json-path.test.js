// 【2026-12-26 逻辑 BUG 评审回归用例】见 docs/code-review/2026-12-26-verified-logic-bugs.md
// 缺陷已修复，原 it.fails / todo 锚点已转正为普通回归用例。
'use strict';

/**
 * 审计复现（2026-12-26）：`mao signal-watcher` 的 `--json-path` 是两种探针类型共用的
 * 字段，但显式传 `--probe-type SCRIPT` 时被当成「非生效侧字段」本地丢弃：
 * - create SCRIPT + JSON_FIELD + --json-path → 本地报「JSON_FIELD 模式必须填写提取路径」
 * - update --probe-type SCRIPT --json-path X → 请求体不带 jsonPath，服务端沿用旧值
 *
 * 预期依据：
 * - skills/mao-cli/reference/signal-watcher.md：「共用可选 ... `--compare-mode`（SCRIPT 仅
 *   HASH / JSON_FIELD）、`--json-path`」「脚本契约：JSON_FIELD=按提取路径取值」
 * - backend-ts/src/signal/types.ts SCRIPT_COMPARE_MODES = ['HASH', 'JSON_FIELD']
 * - backend-ts/src/signal/watcher.service.ts normalizeInput：SCRIPT 只忽略 url/method/headers/body
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const signalWatcher = require('../lib/commands/signal-watcher');

function startServer(calls) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, message: 'ok', data: { id: 12 } }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('对照：HTTP + JSON_FIELD 显式传 --json-path 时进入请求体', () => {
  const patch = signalWatcher.validate(signalWatcher.collectFields({
    name: '库存监控', 'agent-id': '3', url: 'https://api.example.com/stock',
    'compare-mode': 'JSON_FIELD', 'json-path': 'data.list.0.price', 'prompt-template': '价格变化：{diff}',
  }), { creating: true });
  assert.equal(patch.jsonPath, 'data.list.0.price');
});

test('create：SCRIPT + JSON_FIELD + --json-path 应带 jsonPath（脚本 stdout 按路径取值）', () => {
  let patch;
  assert.doesNotThrow(() => {
    patch = signalWatcher.validate(signalWatcher.collectFields({
      name: '磁盘水位', 'agent-id': '3', 'probe-type': 'SCRIPT', 'script-path': 'work/ops/sentinels/disk.sh',
      'compare-mode': 'JSON_FIELD', 'json-path': 'data.list.0.price', 'prompt-template': '水位异常：{diff}',
    }), { creating: true });
  }, '显式传了 --json-path，create 不应被本地校验拒绝');
  assert.equal(patch.jsonPath, 'data.list.0.price');
});

test('update：--probe-type SCRIPT --json-path 应随 PUT 下发', async () => {
  const calls = [];
  const { server, baseUrl } = await startServer(calls);
  // collectFields 会往 stderr 打「忽略了非生效侧字段」提示，这里静音避免污染测试输出
  const origWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    await signalWatcher.handle({
      subcommand: 'update',
      rest: [],
      flags: { id: '12', 'probe-type': 'SCRIPT', 'json-path': 'data.price' },
      globals: { baseUrl, token: 'jwt-token', json: true, raw: false },
    });
  } finally {
    process.stderr.write = origWrite;
    server.close();
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].body.jsonPath, 'data.price');
});
