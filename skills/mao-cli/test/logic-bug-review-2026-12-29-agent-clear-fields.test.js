'use strict';

// 2026-12-29 逻辑 BUG 评审复现锚点（skills/mao-cli/lib/commands/agent.js）
// 见 docs/code-review/2026-12-29-verified-logic-bugs.md BUG-5。
// buildAgentBody 对 --skill-names / --mcp-server-ids / --http-tool-ids /
// --git-allowed-domains 复用 parseCsv，而 parseCsv 把空串折叠成 undefined，
// 导致 `mao agent update --xxx ''` 无法清空覆盖（前三个应下发 [] 清空绑定，
// gitAllowedDomains 四态下应下发 null 清空/未配置，[] 是显式禁止），字段被静默跳过。
// 已修复：所有断言转正为普通回归用例。

const test = require('node:test');
const assert = require('node:assert/strict');
const agent = require('../lib/commands/agent');

async function captureUpdate(flags) {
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
    await agent.handle({
      subcommand: 'update',
      flags: { id: '1', ...flags },
      globals: { baseUrl: 'http://test', token: 't', timeoutMs: 500, json: true, raw: true },
    });
  } finally {
    global.fetch = originalFetch;
    process.stdout.write = originalWrite;
  }
  return captured;
}

test('agent update：三个绑定列表空串应下发空数组，git-allowed-domains 空串应下发 null', async () => {
  const fields = ['skill-names', 'mcp-server-ids', 'http-tool-ids'];
  const expected = ['skillNames', 'mcpServerIds', 'httpToolIds'];
  for (let i = 0; i < fields.length; i++) {
    const captured = await captureUpdate({ [fields[i]]: '', description: 'x' });
    assert.ok(
      Object.prototype.hasOwnProperty.call(captured.body, expected[i]),
      `--${fields[i]} '' 未进入请求体 body=${JSON.stringify(captured.body)}`,
    );
    assert.deepEqual(captured.body[expected[i]], []);
  }
  // 后端 agent.gitAllowedDomains 是四态：null=清空/未配置，[]=显式禁止注入。
  const capturedGit = await captureUpdate({ 'git-allowed-domains': '', description: 'x' });
  assert.ok(
    Object.prototype.hasOwnProperty.call(capturedGit.body, 'gitAllowedDomains'),
    `--git-allowed-domains '' 未进入请求体 body=${JSON.stringify(capturedGit.body)}`,
  );
  assert.equal(capturedGit.body.gitAllowedDomains, null);
});

test('agent update：仅传 --skill-names 空串应可清空，而非报“请至少提供一个更新字段”', async () => {
  const captured = await captureUpdate({ 'skill-names': '' });
  assert.deepEqual(captured.body.skillNames, []);
});

test('对照：显式非空列表仍正常解析并发送', async () => {
  const captured = await captureUpdate({
    'skill-names': 'git-helper,review',
    'mcp-server-ids': '1,2',
    'http-tool-ids': '3',
    'git-allowed-domains': 'github.com,gitlab.com',
  });
  assert.deepEqual(captured.body.skillNames, ['git-helper', 'review']);
  assert.deepEqual(captured.body.mcpServerIds, [1, 2]);
  assert.deepEqual(captured.body.httpToolIds, [3]);
  assert.deepEqual(captured.body.gitAllowedDomains, ['github.com', 'gitlab.com']);
});
