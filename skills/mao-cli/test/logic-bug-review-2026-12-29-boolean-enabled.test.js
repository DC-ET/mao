'use strict';

// 2026-12-29 逻辑 BUG 评审复现锚点（skills/mao-cli/lib/commands/http-tool.js、mcp.js）
// 见 docs/code-review/2026-12-29-verified-logic-bugs.md BUG-6。
// `--enabled` 帮助文案要求 true|false，但两处命令手写 enabledRaw === 'true' || === '1'，
// 其它任意输入（TRUE / yes / 2）都静默折算为 false，可能把工具/偏好误停用。
// 已修复：改用 optionalBoolean（非法输入明确报错），锚点转正为普通回归用例。

const test = require('node:test');
const assert = require('node:assert/strict');
const httpTool = require('../lib/commands/http-tool');
const mcp = require('../lib/commands/mcp');

async function captureFetch(run) {
  let captured = null;
  const originalFetch = global.fetch;
  const originalWrite = process.stdout.write;
  global.fetch = async (url, init) => {
    captured = { url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null };
    return new Response(JSON.stringify({ code: 0, message: 'ok', data: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  process.stdout.write = () => true;
  try {
    await run();
  } catch (error) {
    return { error };
  } finally {
    global.fetch = originalFetch;
    process.stdout.write = originalWrite;
  }
  return { captured };
}

function assertNotSilentlyDisabled(outcome, kind, detail) {
  if (outcome.error) return; // 按 args.js optionalBoolean 口径抛错也可接受
  assert.ok(outcome.captured, `${detail} 未发出请求`);
  const enabled = kind === 'mcp'
    ? outcome.captured.body.items[0].enabled
    : outcome.captured.body.enabled;
  assert.notEqual(enabled, false, `${detail} 把非法输入静默折算成了 enabled=false`);
}

test('http-tool set-enabled：--enabled TRUE/yes/2 不得静默变成 false', async () => {
  for (const raw of ['TRUE', 'yes', '2']) {
    const outcome = await captureFetch(() => httpTool.run(
      { baseUrl: 'http://test/api/v1', token: 't', raw: true },
      'set-enabled',
      [],
      { id: '7', enabled: raw },
    ));
    assertNotSilentlyDisabled(outcome, 'http-tool', `http-tool(${raw})`);
  }
});

test('mcp preferences-set：--enabled TRUE/YES/2 不得静默变成 false', async () => {
  for (const raw of ['TRUE', 'YES', '2']) {
    const outcome = await captureFetch(() => mcp.run(
      { baseUrl: 'http://test/api/v1', token: 't', raw: true },
      'preferences-set',
      [],
      { 'server-id': '3', enabled: raw },
    ));
    assertNotSilentlyDisabled(outcome, 'mcp', `mcp(${raw})`);
  }
});

test('对照：true/1/false/0 四种合法输入仍按布尔值发送', async () => {
  for (const [raw, expected] of [['true', true], ['1', true], ['false', false], ['0', false]]) {
    const outcome = await captureFetch(() => httpTool.run(
      { baseUrl: 'http://test/api/v1', token: 't', raw: true },
      'set-enabled',
      [],
      { id: '7', enabled: raw },
    ));
    assert.equal(outcome.error, undefined);
    assert.equal(outcome.captured.body.enabled, expected);
  }
});
