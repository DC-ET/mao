'use strict';

/**
 * mao-cli 设备查询 / 会话发送与提问回答 / create 默认值回归用例。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const device = require('../lib/commands/device');
const session = require('../lib/commands/session');
const { GLOBAL_HELP } = require('../lib/cli');

function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const entry = {
        method: req.method,
        url: req.url,
        body: raw ? JSON.parse(raw) : null,
      };
      requests.push(entry);
      try {
        const payload = await handler(entry, requests.length);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 500, message: err.message, data: null }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => new Promise((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

function globals(baseUrl) {
  return { baseUrl, token: 't', timeoutMs: 2000, json: true };
}

test('帮助文本：明确不支持不再声明消息发送，并列出 device 与 send/answer', () => {
  assert.doesNotMatch(GLOBAL_HELP, /明确不支持[\s\S]*消息发送、/);
  assert.match(GLOBAL_HELP, /session send/);
  assert.match(GLOBAL_HELP, /device\s+本人本地设备/);
});

test('device list 透传 current-device-id 到 query', async (t) => {
  const server = await startServer(() => ({ code: 0, data: { localDevices: [], onlineClients: [] } }));
  t.after(() => server.close());
  await device.handle({
    subcommand: 'list',
    rest: [],
    flags: { 'current-device-id': 'me-1' },
    globals: globals(server.baseUrl),
  });
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].method, 'GET');
  assert.equal(server.requests[0].url, '/api/v1/users/me/devices?deviceId=me-1');
});

test('device rename 编码路径并提交 deviceName', async (t) => {
  const server = await startServer(() => ({ code: 0, data: { deviceId: 'dev/1' } }));
  t.after(() => server.close());
  await device.handle({
    subcommand: 'rename',
    rest: ['dev/1'],
    flags: { name: '办公 Mac', 'current-device-id': 'me-1' },
    globals: globals(server.baseUrl),
  });
  assert.equal(server.requests[0].method, 'PATCH');
  assert.equal(server.requests[0].url, '/api/v1/users/me/devices/dev%2F1?deviceId=me-1');
  assert.deepEqual(server.requests[0].body, { deviceName: '办公 Mac' });
});

test('device workspaces 请求指定设备工作区；缺 deviceId 与缺 --name 报错', async (t) => {
  const server = await startServer(() => ({ code: 0, data: [] }));
  t.after(() => server.close());
  await device.handle({
    subcommand: 'workspaces',
    rest: ['dev-2'],
    flags: {},
    globals: globals(server.baseUrl),
  });
  assert.equal(server.requests[0].url, '/api/v1/users/me/devices/dev-2/local-workspaces');
  await assert.rejects(
    () => device.handle({ subcommand: 'workspaces', rest: [], flags: {}, globals: globals(server.baseUrl) }),
    /缺少必填参数 <deviceId>/,
  );
  await assert.rejects(
    () => device.handle({ subcommand: 'rename', rest: ['dev-2'], flags: {}, globals: globals(server.baseUrl) }),
    /缺少必填参数 --name/,
  );
});

test('readAgentCliDeviceId 合法 id 生效，缺失/坏 JSON/非法 id 忽略', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-cli-device-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'device.json');
  fs.writeFileSync(file, JSON.stringify({ id: 'dev_123-A' }));
  assert.equal(session.readAgentCliDeviceId(file), 'dev_123-A');
  fs.writeFileSync(file, '{bad json');
  assert.equal(session.readAgentCliDeviceId(file), undefined);
  fs.writeFileSync(file, JSON.stringify({ id: 'a/b' }));
  assert.equal(session.readAgentCliDeviceId(file), undefined);
  assert.equal(session.readAgentCliDeviceId(path.join(dir, 'missing.json')), undefined);
});

test('session create 默认 PROXY / source=cli 并自动探测本机 currentDeviceId', async (t) => {
  const server = await startServer(() => ({ code: 0, data: { id: 1 } }));
  t.after(() => server.close());
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-cli-home-'));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(home, '.mao', 'agent-cli'), { recursive: true });
  fs.writeFileSync(path.join(home, '.mao', 'agent-cli', 'device.json'), JSON.stringify({ id: 'dev-auto' }));

  await session.handle({
    subcommand: 'create',
    flags: { 'agent-id': 1, 'execution-mode': 'CLOUD', 'workspace-mode': 'new' },
    globals: globals(server.baseUrl),
  });
  assert.deepEqual(server.requests[0].body, {
    agentId: 1,
    executionMode: 'CLOUD',
    workspaceMode: 'new',
    permissionLevel: 'PROXY',
    source: 'cli',
    currentDeviceId: 'dev-auto',
  });

  await session.handle({
    subcommand: 'create',
    flags: {
      'agent-id': 1,
      'execution-mode': 'CLOUD',
      'workspace-mode': 'new',
      'permission-level': 'READ_ONLY',
      source: 'desktop',
      'current-device-id': 'dev-explicit',
    },
    globals: globals(server.baseUrl),
  });
  assert.equal(server.requests[1].body.permissionLevel, 'READ_ONLY');
  assert.equal(server.requests[1].body.source, 'desktop');
  assert.equal(server.requests[1].body.currentDeviceId, 'dev-explicit');
});

test('session send 异步提交文本并支持 current 会话 id', async (t) => {
  const server = await startServer(() => ({
    code: 0,
    data: { sessionId: 7, eventId: 'evt-1', messageId: 5, executionId: 'exec-1', queued: false },
  }));
  t.after(() => server.close());
  const old = process.env.MAO_SESSION_ID;
  process.env.MAO_SESSION_ID = '7';
  t.after(() => {
    if (old === undefined) delete process.env.MAO_SESSION_ID;
    else process.env.MAO_SESSION_ID = old;
  });

  await session.handle({
    subcommand: 'send',
    flags: { id: 'current', content: '--hello 以短横线开头', 'event-id': 'evt-1', 'model-id': 3 },
    globals: globals(server.baseUrl),
  });
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].method, 'POST');
  assert.equal(server.requests[0].url, '/api/v1/sessions/7/messages');
  assert.deepEqual(server.requests[0].body, { content: '--hello 以短横线开头', eventId: 'evt-1', modelId: 3 });

  await assert.rejects(
    () => session.handle({ subcommand: 'send', flags: { id: 7 }, globals: globals(server.baseUrl) }),
    /缺少必填参数 --content/,
  );
});

test('session send --wait 遇到 queued=true 不轮询直接结束', async (t) => {
  const server = await startServer((req) => {
    if (req.url.endsWith('/messages')) {
      return { code: 0, data: { sessionId: 12, eventId: null, messageId: null, executionId: 'e', queued: true, queueId: 9 } };
    }
    throw new Error(`不应轮询: ${req.url}`);
  });
  t.after(() => server.close());
  await session.handle({
    subcommand: 'send',
    flags: { id: 12, content: '排队', wait: true },
    globals: globals(server.baseUrl),
    pollIntervalMs: 1,
  });
  assert.equal(server.requests.length, 1);
});

test('--wait 各终态：完成输出 lastMessage；待答/待审批退出 3；失败/取消退出 1', async (t) => {
  const server = await startServer((req) => {
    if (req.url.endsWith('/messages')) {
      return {
        code: 0,
        data: {
          messages: [
            { id: 1, role: 'USER', content: '问题' },
            { id: 2, role: 'ASSISTANT', content: '最终回答' },
            { id: 'pending-ask-q1', role: 'ASSISTANT', content: '待答' },
            { id: 3, role: 'ASSISTANT', content: '   ' },
          ],
        },
      };
    }
    const phase = server.phase;
    return {
      code: 0,
      data: {
        phase,
        pendingQuestions: server.pendingQuestions ?? [],
        pendingApprovalCount: server.pendingApprovalCount ?? 0,
        failureReason: phase === 'FAILED' ? '模型超时' : null,
      },
    };
  });
  t.after(() => server.close());

  server.phase = 'RUNNING';
  server.pendingQuestions = [{ requestId: 'q1', questions: [{ id: 'a' }] }];
  await assert.rejects(
    () => session.handle({ subcommand: 'send', flags: { id: 12, content: 'hi', wait: true }, globals: globals(server.baseUrl), pollIntervalMs: 1 }),
    (err) => err.exitCode === 3,
  );
  server.pendingQuestions = [];
  server.pendingApprovalCount = 1;
  server.phase = 'WAITING_APPROVAL';
  await assert.rejects(
    () => session.handle({ subcommand: 'send', flags: { id: 12, content: 'hi', wait: true }, globals: globals(server.baseUrl), pollIntervalMs: 1 }),
    (err) => err.exitCode === 3,
  );
  server.pendingApprovalCount = 0;
  server.phase = 'FAILED';
  await assert.rejects(
    () => session.handle({ subcommand: 'send', flags: { id: 12, content: 'hi', wait: true }, globals: globals(server.baseUrl), pollIntervalMs: 1 }),
    (err) => err.exitCode === 1,
  );
  server.phase = 'CANCELLED';
  await assert.rejects(
    () => session.handle({ subcommand: 'send', flags: { id: 12, content: 'hi', wait: true }, globals: globals(server.baseUrl), pollIntervalMs: 1 }),
    (err) => err.exitCode === 1,
  );

  server.phase = 'COMPLETED';
  const value = await session.waitForSession({
    common: { baseUrl: server.baseUrl, token: 't', timeoutMs: 2000 },
    sessionId: 12,
    accepted: { sessionId: 12 },
    globals: { json: true },
    timeoutSec: 5,
    pollIntervalMs: 1,
  });
  assert.equal(value.lastMessage, '最终回答');
});

test('waitForSession：RUNNING→IDLE→CANCELLING→COMPLETED 持续轮询，超时退出 124', async () => {
  let poll = 0;
  const phases = ['RUNNING', 'IDLE', 'CANCELLING', 'COMPLETED'];
  const server = await startServer((req) => {
    if (req.url.endsWith('/messages')) {
      return { code: 0, data: { messages: [{ id: 1, role: 'ASSISTANT', content: 'ok' }] } };
    }
    const phase = phases[Math.min(poll, phases.length - 1)];
    poll += 1;
    return { code: 0, data: { phase } };
  });
  try {
    const value = await session.waitForSession({
      common: { baseUrl: server.baseUrl, token: 't', timeoutMs: 2000 },
      sessionId: 12,
      accepted: {},
      globals: { json: true },
      timeoutSec: 5,
      pollIntervalMs: 1,
    });
    assert.equal(value.lastMessage, 'ok');
    assert.equal(server.requests.filter((r) => r.url.endsWith('/sessions/12')).length, 4);

    let clock = 0;
    const timeoutServer = await startServer(() => ({ code: 0, data: { phase: 'RUNNING' } }));
    try {
      await assert.rejects(
        () => session.waitForSession({
          common: { baseUrl: timeoutServer.baseUrl, token: 't', timeoutMs: 2000 },
          sessionId: 12,
          accepted: {},
          globals: { json: true },
          timeoutSec: 5,
          pollIntervalMs: 10,
          sleepFn: async (ms) => { clock += ms; },
          nowFn: () => clock,
        }),
        (err) => err.exitCode === 124,
      );
    } finally {
      await timeoutServer.close();
    }
  } finally {
    await server.close();
  }
});

test('extractLastAssistantText 跳过伪消息与空文本/工具行', () => {
  assert.equal(session.extractLastAssistantText([
    { id: 1, role: 'USER', content: '问题' },
    { id: 2, role: 'ASSISTANT', content: '前一条' },
    { id: 3, role: 'ASSISTANT', content: ' \n ' },
    { id: 4, role: 'TOOL', content: '工具输出' },
    { id: 'pending-ask-q', role: 'ASSISTANT', content: '待答' },
  ]), '前一条');
  assert.equal(session.extractLastAssistantText({ messages: [{ id: 1, role: 'ASSISTANT', content: 'ok' }] }), 'ok');
});

test('session answer 自动选唯一 pendingQuestions，并编码 requestId', async (t) => {
  const server = await startServer((req) => {
    if (req.method === 'GET') {
      return { code: 0, data: { pendingQuestions: [{ requestId: 'call:1.2', questions: [] }] } };
    }
    return { code: 0, data: { requestId: 'call:1.2', answered: true } };
  });
  t.after(() => server.close());
  await session.handle({
    subcommand: 'answer',
    flags: { id: 12, answers: '[{"question":"Q","selectedLabels":["A"]}]' },
    globals: globals(server.baseUrl),
  });
  assert.equal(server.requests[0].method, 'GET');
  assert.equal(server.requests[0].url, '/api/v1/sessions/12');
  assert.equal(server.requests[1].method, 'POST');
  assert.equal(server.requests[1].url, '/api/v1/sessions/12/questions/call%3A1.2/answer');
  assert.deepEqual(server.requests[1].body, { answers: [{ question: 'Q', selectedLabels: ['A'] }] });

  const second = await startServer((req) => (req.method === 'GET'
    ? { code: 0, data: { pendingQuestions: [] } }
    : { code: 0, data: {} }));
  t.after(() => second.close());
  await assert.rejects(
    () => session.handle({ subcommand: 'answer', flags: { id: 12, answers: '[]' }, globals: globals(second.baseUrl) }),
    /当前没有待回答问题/,
  );
  const third = await startServer(() => ({
    code: 0,
    data: { pendingQuestions: [{ requestId: 'a' }, { requestId: 'b' }] },
  }));
  t.after(() => third.close());
  await assert.rejects(
    () => session.handle({ subcommand: 'answer', flags: { id: 12, answers: '[]' }, globals: globals(third.baseUrl) }),
    /请用 --request-id 指定/,
  );
});

test('session answer 显式 request-id 跳过 GET；非法 JSON/非数组本地报错', async (t) => {
  const server = await startServer(() => ({ code: 0, data: { requestId: 'rid 1', answered: true } }));
  t.after(() => server.close());
  await session.handle({
    subcommand: 'answer',
    flags: { id: 12, 'request-id': 'rid:1', answers: '[]' },
    globals: globals(server.baseUrl),
  });
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].url, '/api/v1/sessions/12/questions/rid%3A1/answer');
  await assert.rejects(
    () => session.handle({ subcommand: 'answer', flags: { id: 12, 'request-id': 'r', answers: '{bad' }, globals: globals(server.baseUrl) }),
    /必须是合法 JSON/,
  );
  await assert.rejects(
    () => session.handle({ subcommand: 'answer', flags: { id: 12, 'request-id': 'r', answers: '{}' }, globals: globals(server.baseUrl) }),
    /必须是 JSON 数组/,
  );
  await assert.rejects(
    () => session.handle({ subcommand: 'answer', flags: { id: 12, 'request-id': '..', answers: '[]' }, globals: globals(server.baseUrl) }),
    /--request-id 非法/,
  );
  assert.equal(server.requests.length, 1);
});

test('非法 --timeout 在发送/回答前本地报错，不产生任何写请求', async (t) => {
  const server = await startServer(() => ({ code: 0, data: { ok: true } }));
  t.after(() => server.close());
  const g = globals(server.baseUrl);
  await assert.rejects(
    () => session.handle({ subcommand: 'send', flags: { id: 12, content: 'hi', timeout: 'abc' }, globals: g }),
    /必须是数字/,
  );
  await assert.rejects(
    () => session.handle({ subcommand: 'send', flags: { id: 12, content: 'hi', 'timeout': -1 }, globals: g }),
    /必须是非负数字/,
  );
  await assert.rejects(
    () => session.handle({ subcommand: 'send', flags: { id: 12, content: 'hi', timeout: true }, globals: g }),
    /--timeout 需要数字值/,
  );
  await assert.rejects(
    () => session.handle({ subcommand: 'answer', flags: { id: 12, 'request-id': 'q1', answers: '[]', wait: true, timeout: 'bad' }, globals: g }),
    /必须是数字/,
  );
  assert.equal(server.requests.length, 0);
});
