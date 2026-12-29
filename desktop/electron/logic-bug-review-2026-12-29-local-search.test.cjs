'use strict';

// 2026-12-29 逻辑 BUG 评审回归用例（desktop/electron/localSearch.cjs）
// 见 docs/code-review/2026-12-29-verified-logic-bugs.md BUG-2。
// rg 分支改用 --json 输出后，context 事件不会混入 matches，且按 Node 回退同形
// 填充 context_before / context_after；路径/内容含冒号也不再被误切。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocalSearch } = require('./localSearch.cjs');

function withTmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-search-bug-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rgJson(values) {
  return values.map((event) => JSON.stringify(event)).join('\n') + '\n';
}

test('rg JSON 分支：上下文行（内容含两个冒号）不得混入 matches，且挂到相邻命中', async (t) => {
  const dir = withTmpdir(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'before: 10:00\nfoo: bar\nafter: 11:00\n');

  const fakeExecFile = (cmd, args, optsOrCb, maybeCb) => {
    const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
    if (args[0] === '--version') {
      process.nextTick(() => cb(null, 'ripgrep 14.0.0\n', ''));
      return;
    }
    assert.ok(args.includes('--json'));
    assert.ok(args.includes('--context'));
    process.nextTick(() => cb(null, rgJson([
      { type: 'context', data: { path: { text: 'a.txt' }, line_number: 1, lines: { text: 'before: 10:00\n' } } },
      { type: 'match', data: { path: { text: 'a.txt' }, line_number: 2, lines: { text: 'foo: bar\n' } } },
      { type: 'context', data: { path: { text: 'a.txt' }, line_number: 3, lines: { text: 'after: 11:00\n' } } },
    ]), ''));
  };

  const search = createLocalSearch({
    resolveWorkspacePath: (filePath, workspace) => (path.isAbsolute(filePath) ? filePath : path.join(workspace, filePath)),
    getCurrentWorkspace: () => dir,
    execFileImpl: fakeExecFile,
  });

  const result = await search.handleGrepSearch({ pattern: 'foo', context_lines: 1 }, dir, 42);
  assert.equal(result.matches.length, 1, `实际 matches=${JSON.stringify(result.matches)}`);
  assert.deepEqual(result.matches[0], {
    file: 'a.txt',
    line: 2,
    content: 'foo: bar',
    context_before: ['before: 10:00'],
    context_after: ['after: 11:00'],
  });
});

test('对照：命中行内容与路径含冒号仍按 JSON 字段完整解析', async (t) => {
  const dir = withTmpdir(t);

  const fakeExecFile = (cmd, args, optsOrCb, maybeCb) => {
    const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
    if (args[0] === '--version') {
      process.nextTick(() => cb(null, 'ripgrep 14.0.0\n', ''));
      return;
    }
    process.nextTick(() => cb(null, rgJson([
      { type: 'match', data: { path: { text: 'weird:dir/a.js' }, line_number: 12, lines: { text: 'x:12:y\n' } } },
    ]), ''));
  };

  const search = createLocalSearch({
    resolveWorkspacePath: (filePath, workspace) => (path.isAbsolute(filePath) ? filePath : path.join(workspace, filePath)),
    getCurrentWorkspace: () => dir,
    execFileImpl: fakeExecFile,
  });

  const result = await search.handleGrepSearch({ pattern: 'x', context_lines: 1 }, dir, 42);
  assert.deepEqual(result.matches, [{ file: 'weird:dir/a.js', line: 12, content: 'x:12:y' }]);
});
