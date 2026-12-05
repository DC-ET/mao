'use strict';

/**
 * `pref task-panel set` 的分组头像写入语义单测（node --test 直载，零依赖）。
 *
 * 核心回归：groupAvatars 是整表覆盖字段，用 `--group-avatar` 改一条时绝不能
 * 把其他分组的头像抹掉（曾发生：CLI 单条 JSON 提交导致其他工作区头像全部消失）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const pref = require('../lib/commands/pref');

/**
 * 最小偏好服务：GET 回当前 state；PUT 按 putHandlers 顺序决定成功或冲突。
 * handler(body, state) 返回 `{ state }`（成功，写入新状态）或
 * `{ conflict: true, state? }`（冲突；带 state 表示并发端已写入的新状态）。
 */
function startServer(initialState, putHandlers) {
  let state = initialState;
  const puts = [];
  const gets = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const send = (payload) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET') {
        gets.push(state);
        send({ code: 0, message: 'ok', data: state });
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      puts.push(body);
      const handler = putHandlers[Math.min(puts.length - 1, putHandlers.length - 1)];
      const outcome = handler ? handler(body, state) : { state: body };
      if (outcome.state !== undefined) state = outcome.state;
      if (outcome.conflict) {
        send({ code: 3032, message: '偏好设置已在其他端被修改，请刷新后重试', data: null });
        return;
      }
      send({ code: 0, message: 'ok', data: state });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        puts,
        gets,
        get state() {
          return state;
        },
      });
    });
  });
}

async function runSet(baseUrl, flags, repeated) {
  await pref.handle({
    subcommand: 'task-panel',
    rest: ['set'],
    flags,
    repeated,
    globals: { baseUrl, json: true },
  });
}

/** 命令会把结果打到 stdout，这里接受这点（不拦截：`node --test` 的 TAP 结果也走 stdout）。 */
function quiet(fn) {
  return Promise.resolve().then(fn);
}

test('单键增量：只改一个分组，其他分组头像保留', async (t) => {
  const server = await startServer(
    {
      groupAliases: { 'CLOUD:/a': '前一个别名' },
      groupAvatars: {
        'CLOUD:/mao': '/uploads/1.png',
        'CLOUD:/pwdkeeper': '/uploads/2.jpg',
      },
      foldedGroups: ['CLOUD:/folded'],
      version: 567,
    },
    [(body) => ({ state: { ...body, version: 568 } })],
  );
  t.after(() => server.server.close());

  await quiet(() => runSet(server.baseUrl, {}, { 'group-avatar': ['CLOUD:/bookly=/uploads/3.png'] }));

  assert.equal(server.puts.length, 1);
  assert.deepEqual(server.puts[0].groupAvatars, {
    'CLOUD:/mao': '/uploads/1.png',
    'CLOUD:/pwdkeeper': '/uploads/2.jpg',
    'CLOUD:/bookly': '/uploads/3.png',
  });
  // 没传的字段不能被顺手覆盖
  assert.equal(server.puts[0].groupAliases, undefined);
  assert.equal(server.puts[0].foldedGroups, undefined);
  assert.equal(server.puts[0].expectedVersion, 567);
});

test('单键增量：空 URL 删除该分组头像，其余保留', async (t) => {
  const server = await startServer(
    {
      groupAliases: {},
      groupAvatars: { 'CLOUD:/mao': '/uploads/1.png', 'CLOUD:/pwdkeeper': '/uploads/2.jpg' },
      foldedGroups: [],
      version: 3,
    },
    [(body) => ({ state: { ...body, version: 4 } })],
  );
  t.after(() => server.server.close());

  await quiet(() => runSet(server.baseUrl, {}, { 'group-avatar': ['CLOUD:/mao='] }));

  assert.deepEqual(server.puts[0].groupAvatars, { 'CLOUD:/pwdkeeper': '/uploads/2.jpg' });
});

test('一次传多条 --group-avatar 会合并进同一张表', async (t) => {
  const server = await startServer(
    { groupAliases: {}, groupAvatars: { 'CLOUD:/mao': '/uploads/1.png' }, foldedGroups: [], version: 5 },
    [(body) => ({ state: { ...body, version: 6 } })],
  );
  t.after(() => server.server.close());

  await quiet(() => runSet(server.baseUrl, {}, {
    'group-avatar': ['CLOUD:/a=/uploads/a.png', 'CLOUD:/b=/uploads/b.png'],
  }));

  assert.equal(server.puts.length, 1);
  assert.deepEqual(server.puts[0].groupAvatars, {
    'CLOUD:/mao': '/uploads/1.png',
    'CLOUD:/a': '/uploads/a.png',
    'CLOUD:/b': '/uploads/b.png',
  });
});

test('版本冲突时自动重取合并重试，保住并发端新增的头像', async (t) => {
  const server = await startServer(
    {
      groupAliases: {},
      groupAvatars: { 'CLOUD:/mao': '/uploads/1.png' },
      foldedGroups: [],
      version: 10,
    },
    [
      // 第一次提交：别的端抢先写入（新增 newbie 头像）并把版本推到 11
      () => ({
        conflict: true,
        state: {
          groupAliases: {},
          groupAvatars: { 'CLOUD:/mao': '/uploads/1.png', 'CLOUD:/newbie': '/uploads/9.png' },
          foldedGroups: [],
          version: 11,
        },
      }),
      (body) => ({ state: { ...body, version: 12 } }),
    ],
  );
  t.after(() => server.server.close());

  await quiet(() => runSet(server.baseUrl, {}, { 'group-avatar': ['CLOUD:/bookly=/uploads/3.png'] }));

  assert.equal(server.puts.length, 2, '冲突后应重试一次');
  assert.equal(server.puts[0].expectedVersion, 10);
  assert.equal(server.puts[1].expectedVersion, 11, '重试应改用重取到的新版本');
  assert.deepEqual(server.puts[1].groupAvatars, {
    'CLOUD:/mao': '/uploads/1.png',
    'CLOUD:/newbie': '/uploads/9.png',
    'CLOUD:/bookly': '/uploads/3.png',
  });
});

test('持续冲突时最多重试到上限后报错', async (t) => {
  const server = await startServer(
    { groupAliases: {}, groupAvatars: {}, foldedGroups: [], version: 30 },
    [() => ({ conflict: true })],
  );
  t.after(() => server.server.close());

  await assert.rejects(
    () => quiet(() => runSet(server.baseUrl, {}, { 'group-avatar': ['CLOUD:/a=/uploads/a.png'] })),
    (err) => err.code === 3032,
  );
  assert.equal(server.puts.length, 3, '首次 + 2 次重试');
});

test('显式传 --expected-version 时不自动重试，冲突直接报错', async (t) => {
  const server = await startServer(
    { groupAliases: {}, groupAvatars: { 'CLOUD:/mao': '/uploads/1.png' }, foldedGroups: [], version: 20 },
    [() => ({ conflict: true })],
  );
  t.after(() => server.server.close());

  await assert.rejects(
    () => quiet(() => runSet(
      server.baseUrl,
      { 'expected-version': '19' },
      { 'group-avatar': ['CLOUD:/bookly=/uploads/3.png'] },
    )),
    (err) => err.code === 3032,
  );
  assert.equal(server.puts.length, 1);
  assert.equal(server.puts[0].expectedVersion, 19);
});

test('--group-avatars 与 --group-avatar 不能同时使用', async () => {
  await assert.rejects(
    () => quiet(() => runSet(
      'http://127.0.0.1:1',
      { 'group-avatars': '{"a":"/uploads/a.png"}' },
      { 'group-avatar': ['a=/uploads/b.png'] },
    )),
    /不能同时使用/,
  );
});

test('--group-avatar 缺少 = 时给出可操作报错', async () => {
  await assert.rejects(
    () => quiet(() => runSet('http://127.0.0.1:1', {}, { 'group-avatar': ['CLOUD:/mao'] })),
    /需要 <分组 key>=<头像 URL>/,
  );
});

test('--group-avatar 重复指定同一分组时报错，避免歧义', async () => {
  await assert.rejects(
    () => quiet(() => runSet(
      'http://127.0.0.1:1',
      {},
      { 'group-avatar': ['a=/uploads/1.png', 'a=/uploads/2.png'] },
    )),
    /重复指定同一分组/,
  );
});

test('只传 --group-avatar 也满足「至少一个字段」校验', async () => {
  // 不应在这里抛「至少提供一个要保存的字段」，而是进入网络请求（连接失败）
  await assert.rejects(
    () => quiet(() => runSet('http://127.0.0.1:1', {}, { 'group-avatar': ['a=/uploads/1.png'] })),
    (err) => !/至少提供一个要保存的字段/.test(err.message),
  );
});
