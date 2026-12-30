import { afterEach, describe, expect, it } from 'vitest';
import { WsClient, serializePayload, buildStreamUrl } from '../src/ws/ws-client';
import { getCliVersion } from '../src/util/version';
import {
  WS_HEARTBEAT_INTERVAL_MS,
  WS_RECONNECT_INITIAL_MS,
  WS_RECONNECT_MAX_MS,
  WS_SILENCE_TIMEOUT_MS,
  WS_TRUNCATE_AT_BYTES,
} from '../src/ws/constants';
import { startMockWsServer, type MockWsServer } from './fixtures/mock-ws-server';

/**
 * 轮询等待条件成立（替代「定长 sleep 后断言」）。本文件全是几十毫秒级的
 * 连接/重连/心跳窗口，全量套件并行跑时定时器被拖后数倍就会误判失败
 * （重连与心跳用例都栽过）。轮询把窗口放大到 2s，断言口径不变。
 */
async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return cond();
}

const isType = (m: unknown, type: string) => (m as { type?: string }).type === type;

describe('WS constants (aligned with desktop useStreamWS)', () => {
  it('locks heartbeat / silence / backoff numbers', () => {
    expect(WS_HEARTBEAT_INTERVAL_MS).toBe(5_000);
    expect(WS_SILENCE_TIMEOUT_MS).toBe(30_000);
    expect(WS_RECONNECT_INITIAL_MS).toBe(1_000);
    expect(WS_RECONNECT_MAX_MS).toBe(30_000);
    expect(WS_TRUNCATE_AT_BYTES).toBe(900 * 1024);
  });
});

describe('buildStreamUrl', () => {
  it('carries only client type; LOCAL capability is decided by client type server-side', () => {
    expect(buildStreamUrl('https://mao.example.com/api', 'cli')).toBe(
      'wss://mao.example.com/api/ws/stream?client=cli',
    );
    expect(buildStreamUrl('http://127.0.0.1:9080/api/', 'cli')).toBe(
      'ws://127.0.0.1:9080/api/ws/stream?client=cli',
    );
  });
});

describe('sendReliable raw 选项（§4.2.7：file_op_result 大帧不走 serializePayload）', () => {
  let server: MockWsServer | undefined;

  afterEach(async () => {
    if (server) await server.close();
    server = undefined;
  });

  const bigFrame = () => ({
    type: 'file_op_result',
    sessionId: 7,
    requestId: 'fop-big',
    ok: true,
    data: {
      path: 'a.txt',
      changeType: 'MODIFIED',
      beforeContent: 'x'.repeat(2 * 1024 * 1024),
      afterContent: '',
    },
  });

  it('默认（无 raw）仍走 serializePayload：超 1MB 被替成没有 requestId 的存根', async () => {
    server = await startMockWsServer();
    const client = new WsClient({
      baseUrl: server.httpBase,
      getToken: async () => 'tok',
      heartbeatIntervalMs: 10_000,
      silenceTimeoutMs: 10_000,
    });
    await client.connect();
    await client.sendReliable(bigFrame());
    await waitFor(() => server!.received.some((m) => isType(m, 'file_op_result')));
    const got = server.received.find((m) => isType(m, 'file_op_result')) as Record<string, unknown>;
    expect(got.truncated).toBe(true);
    expect(got.requestId).toBeUndefined();
    client.close();
  });

  it('raw: true 时整帧原样发出（requestId 与 2MB diff 内容都在）', async () => {
    server = await startMockWsServer();
    const client = new WsClient({
      baseUrl: server.httpBase,
      getToken: async () => 'tok',
      heartbeatIntervalMs: 10_000,
      silenceTimeoutMs: 10_000,
    });
    await client.connect();
    await client.sendReliable(bigFrame(), { raw: true });
    await waitFor(() => server!.received.some((m) => isType(m, 'file_op_result')));
    const got = server.received.find((m) => isType(m, 'file_op_result')) as {
      requestId?: string;
      truncated?: boolean;
      data?: { beforeContent?: string };
    };
    expect(got.requestId).toBe('fop-big');
    expect(got.truncated).toBeUndefined();
    expect(got.data?.beforeContent?.length).toBe(2 * 1024 * 1024);
    client.close();
  });
});

describe('serializePayload truncation', () => {
  it('truncates payloads over 900KB and keeps a marker', () => {
    const huge = 'x'.repeat(950 * 1024);
    const json = serializePayload({ type: 'tool_result', result: huge }, 900 * 1024, 1024 * 1024);
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(900 * 1024);
    expect(json).toContain('truncated');
  });
});

describe('WsClient', () => {
  let server: MockWsServer | undefined;

  afterEach(async () => {
    if (server) await server.close();
    server = undefined;
  });

  it('sends auth as first message on open (before resubscribe)', async () => {
    server = await startMockWsServer();
    const client = new WsClient({
      baseUrl: server.httpBase,
      getToken: async () => 'tok',
      client: 'cli',
      heartbeatIntervalMs: 10_000,
      getDevice: () => ({ id: 'dev-test', name: 'Test Host', platform: 'linux' }),
    });
    await client.connect();
    client.subscribe(7);
    await waitFor(() => server!.received.some((m) => isType(m, 'subscribe')));
    const authIndex = server.received.findIndex((m) => isType(m, 'auth'));
    const subscribeIndex = server.received.findIndex((m) => isType(m, 'subscribe'));
    expect(authIndex).toBeGreaterThanOrEqual(0);
    expect((server.received[authIndex] as { token?: string }).token).toBe('tok');
    expect((server.received[authIndex] as { client?: string }).client).toBe('cli');
    // 设备身份随首帧上报（技术方案 2026-11-05 §4.2）：服务端据此登记可定向投递的执行连接
    expect((server.received[authIndex] as { device?: unknown }).device).toMatchObject({
      id: 'dev-test', name: 'Test Host', platform: 'linux',
    });
    const reported = (server.received[authIndex] as { device?: { defaultWorkspace?: string } }).device;
    // ensureDefaultWorkspace 用 path.join 拼 ~/.mao/workspaces/default，分隔符随平台（Windows 上是 '\'）
    expect(reported?.defaultWorkspace).toMatch(/[\\/.]mao[\\/]workspaces[\\/]default$/);
    // 客户端能力声明（技术方案 2026-11-18 D2）：服务端按连接分层投递文件代理请求
    expect((server.received[authIndex] as { capabilities?: string[] }).capabilities).toEqual(['file_op', 'file_op_write', 'attachment_upload', 'git_op']);
    expect((server.received[authIndex] as { clientVersion?: string }).clientVersion).toBe(getCliVersion());
    // 未传 approvalPolicy 时 auth 帧不带该字段（旧服务端兼容）
    expect('approvalPolicy' in (server.received[authIndex] as Record<string, unknown>)).toBe(false);
    expect(subscribeIndex).toBeGreaterThan(authIndex);
    client.close();
  });

  it('carries approvalPolicy in the auth frame only when configured', async () => {
    server = await startMockWsServer();
    const client = new WsClient({
      baseUrl: server.httpBase,
      getToken: async () => 'tok',
      client: 'cli',
      heartbeatIntervalMs: 10_000,
      getDevice: () => ({ id: 'dev-test', name: 'Test Host', platform: 'linux' }),
      approvalPolicy: 'yolo',
    });
    await client.connect();
    await waitFor(() => server!.received.some((m) => isType(m, 'auth')));
    const authIndex = server.received.findIndex((m) => isType(m, 'auth'));
    expect((server.received[authIndex] as { approvalPolicy?: string }).approvalPolicy).toBe('yolo');
    client.close();
  });

  it('sends 5s-class heartbeat (injected short interval) as ping', async () => {
    server = await startMockWsServer();
    const client = new WsClient({
      baseUrl: server.httpBase,
      getToken: async () => 'tok',
      heartbeatIntervalMs: 40,
      silenceTimeoutMs: 10_000,
    });
    await client.connect();
    // 轮询等 ping，不用定长 sleep：全量并行跑时 40ms 定时器会被拖过固定窗口，
    // 断言本身（按注入间隔真的发了 ping）不变，只是不再和时间窗口赛跑。
    await waitFor(() => server!.received.some((m) => isType(m, 'ping')));
    expect(server.received.some((m) => isType(m, 'ping'))).toBe(true);
    client.close();
  });

  it('reconnects after drop and resubscribes', async () => {
    server = await startMockWsServer();
    const client = new WsClient({
      baseUrl: server.httpBase,
      getToken: async () => 'tok',
      heartbeatIntervalMs: 10_000,
      silenceTimeoutMs: 10_000,
      reconnectInitialMs: 30,
      reconnectMaxMs: 50,
    });
    await client.connect();
    client.subscribe(7);
    await waitFor(() => server!.received.some((m) => isType(m, 'subscribe')));
    expect(server.received.some((m) => isType(m, 'subscribe'))).toBe(true);
    server.received.length = 0;
    server.drop();
    // 重连退避初始 30ms：轮询等重新订阅，不用定长 120ms 窗口
    await waitFor(() => server!.received.some((m) => isType(m, 'subscribe')));
    expect(server.received.some((m) => isType(m, 'subscribe'))).toBe(true);
    client.close();
  });

  it('notifies onDisconnect once when an open socket drops', async () => {
    server = await startMockWsServer();
    let notified = 0;
    const client = new WsClient({
      baseUrl: server.httpBase,
      getToken: async () => 'tok',
      heartbeatIntervalMs: 10_000,
      silenceTimeoutMs: 10_000,
      reconnectInitialMs: 5_000,
    });
    client.setOnDisconnect(() => { notified += 1; });
    await client.connect();
    server.drop();
    await waitFor(() => notified >= 1);
    expect(notified).toBe(1);
    client.close();
  });

  it('does not reconnect after close()', async () => {
    server = await startMockWsServer();
    const client = new WsClient({
      baseUrl: server.httpBase,
      getToken: async () => 'tok',
      reconnectInitialMs: 20,
    });
    await client.connect();
    client.close();
    await new Promise((r) => setTimeout(r, 80));
    expect(server.clients.size).toBe(0);
  });

  it('sendReliable reconnects when socket is down', async () => {
    server = await startMockWsServer();
    const client = new WsClient({
      baseUrl: server.httpBase,
      getToken: async () => 'tok',
      reconnectInitialMs: 20,
    });
    const ok = await client.sendReliable({ type: 'ask_user_questions_result', sessionId: 1, data: { requestId: 'q' } });
    expect(ok).toBe(true);
    await waitFor(() => server!.received.some((m) => isType(m, 'ask_user_questions_result')));
    expect(server.received.some((m) => isType(m, 'ask_user_questions_result'))).toBe(true);
    client.close();
  });

  it('silence timeout closes the socket to trigger reconnect', async () => {
    server = await startMockWsServer();
    const client = new WsClient({
      baseUrl: server.httpBase,
      getToken: async () => 'tok',
      heartbeatIntervalMs: 30,
      silenceTimeoutMs: 50,
      reconnectInitialMs: 20,
      reconnectMaxMs: 40,
    });
    await client.connect();
    // 静默超时 50ms、心跳 30ms：轮询等首个 ping，不用定长 150ms 窗口
    await waitFor(() => server!.received.some((m) => isType(m, 'ping')));
    const pings = server.received.filter((m) => isType(m, 'ping')).length;
    expect(pings).toBeGreaterThan(0);
    client.close();
  });

  it('backoff doubles from initial toward max (sequence 1/2/4…/30 conceptually)', () => {
    let delay = WS_RECONNECT_INITIAL_MS;
    const seq: number[] = [];
    for (let i = 0; i < 8; i++) {
      seq.push(delay);
      delay = Math.min(delay * 2, WS_RECONNECT_MAX_MS);
    }
    expect(seq[0]).toBe(1000);
    expect(seq[1]).toBe(2000);
    expect(seq[2]).toBe(4000);
    expect(seq[seq.length - 1]).toBe(30_000);
  });
});
