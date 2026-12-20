'use strict';

/** `mao release` 命令的零依赖单测：本地 mock HTTP 服务记录请求顺序与参数。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const release = require('../lib/commands/release');

function startServer(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({ method: req.method, url: req.url, body });
      const payload = handler(req.method, req.url, body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        calls,
      });
    });
  });
}

function globals(baseUrl, over = {}) {
  return { baseUrl, token: 'jwt-token', json: true, ...over };
}

test('release list 调 GET /admin/releases 并输出结果', async () => {
  const { server, baseUrl, calls } = await startServer(() => ({ code: 0, message: 'ok', data: [{ name: 'a.zip' }] }));
  try {
    await release.handle({ subcommand: 'list', rest: [], flags: {}, globals: globals(baseUrl) });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
    assert.ok(calls[0].url.includes('/api/v1/admin/releases'));
  } finally {
    server.close();
  }
});

test('release upload 逐文件 stage（第二带 token）后 commit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-cli-release-'));
  const fileA = path.join(dir, 'Mao-0.0.543-arm64.dmg');
  const fileB = path.join(dir, 'latest-mac.yml');
  fs.writeFileSync(fileA, 'dmg');
  fs.writeFileSync(fileB, 'version: 0.0.543');

  const { server, baseUrl, calls } = await startServer((method, url) => {
    if (url.includes('/stage')) return { code: 0, message: 'ok', data: { token: 'tok-123', files: [] } };
    if (url.includes('/commit')) return { code: 0, message: 'ok', data: { files: ['a.dmg', 'latest-mac.yml'] } };
    return { code: 404, message: 'not found' };
  });
  try {
    await release.handle({ subcommand: 'upload', rest: [fileA, fileB], flags: {}, globals: globals(baseUrl) });
    const stages = calls.filter((c) => c.url.includes('/stage'));
    const commits = calls.filter((c) => c.url.includes('/commit'));
    assert.equal(stages.length, 2);
    assert.ok(!stages[0].url.includes('token='));
    assert.ok(stages[1].url.includes('token=tok-123'));
    assert.equal(commits.length, 1);
    assert.ok(commits[0].body.includes('tok-123'));
    assert.ok(stages[0].body.includes('Mao-0.0.543-arm64.dmg'));
    assert.ok(stages[1].body.includes('latest-mac.yml'));
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('release upload 文件不存在时直接报错', async () => {
  const { server, baseUrl } = await startServer(() => ({ code: 0, message: 'ok', data: {} }));
  try {
    await assert.rejects(
      release.handle({ subcommand: 'upload', rest: ['/definitely/not/a/file.dmg'], flags: {}, globals: globals(baseUrl) }),
      /文件不存在/,
    );
  } finally {
    server.close();
  }
});

test('release remove 必须显式 --yes，路径参数做 URL 编码', async () => {
  const { server, baseUrl, calls } = await startServer(() => ({ code: 0, message: 'ok', data: { deleted: true } }));
  try {
    await assert.rejects(
      release.handle({ subcommand: 'remove', rest: ['a.zip'], flags: {}, globals: globals(baseUrl) }),
      /--yes/,
    );
    assert.equal(calls.length, 0);

    await release.handle({
      subcommand: 'remove', rest: ['a b.zip'], flags: { yes: true }, globals: globals(baseUrl),
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'DELETE');
    assert.ok(calls[0].url.includes('/admin/releases/a%20b.zip'));
  } finally {
    server.close();
  }
});

test('release upload 收到业务错误时抛出（code !== 0）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-cli-release-'));
  const file = path.join(dir, 'a.zip');
  fs.writeFileSync(file, 'x');
  const { server, baseUrl } = await startServer(() => ({
    code: 3064, message: '客户端发布校验失败', data: null,
  }));
  try {
    await assert.rejects(
      release.handle({ subcommand: 'upload', rest: [file], flags: {}, globals: globals(baseUrl) }),
      /3064|校验失败/,
    );
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('release upload commit 失败后尽力取消暂存，再抛出原错误', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-cli-release-'));
  const file = path.join(dir, 'a.zip');
  fs.writeFileSync(file, 'x');

  const { server, baseUrl, calls } = await startServer((method, url) => {
    if (method === 'POST' && url.includes('/stage')) {
      return { code: 0, message: 'ok', data: { token: 'tok-cancel', files: [] } };
    }
    if (method === 'POST' && url.includes('/commit')) {
      return { code: 3064, message: 'sha512 mismatch', data: null };
    }
    if (method === 'DELETE' && url.includes('/admin/releases/stage/tok-cancel')) {
      return { code: 0, message: 'ok', data: { canceled: true } };
    }
    return { code: 404, message: 'not found' };
  });

  try {
    await assert.rejects(
      release.handle({ subcommand: 'upload', rest: [file], flags: {}, globals: globals(baseUrl) }),
      /sha512 mismatch|3064/,
    );

    const stageIndex = calls.findIndex((c) => c.method === 'POST' && c.url.includes('/stage'));
    const commitIndex = calls.findIndex((c) => c.method === 'POST' && c.url.includes('/commit'));
    const cancelIndex = calls.findIndex(
      (c) => c.method === 'DELETE' && c.url.includes('/admin/releases/stage/tok-cancel'),
    );

    assert.ok(stageIndex >= 0, '应先 stage 文件');
    assert.ok(commitIndex > stageIndex, 'stage 后应 commit');
    assert.ok(cancelIndex > commitIndex, 'commit 失败后应取消暂存');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
