import { describe, expect, it, vi, beforeEach } from 'vitest';
import { StreamingWsHandler, type WsHandlerDeps } from './streaming-ws-handler.js';
import { StreamingWsRegistry, WS_OPEN, type WsSocket } from './streaming-ws-registry.js';
import type { Session } from '../../domain/types.js';
import { JwtService } from '../../crypto/jwt.service.js';
import {
  BROWSER_FRAME_BINARY_HEADER_SIZE,
  decodeBrowserFrameBinary,
  encodeBrowserFrameBinary,
} from '@mao/contracts';
import {
  encodeBrowserFrameBinary as sidecarEncode,
  decodeBrowserFrameBinary as sidecarDecode,
} from '../../../../skills/bundled/browser-use/scripts/browser-frame-binary.mjs';
import {
  BROWSER_FRAME_BINARY_HEADER_SIZE as backendHeaderSize,
  decodeBrowserFrameBinary as backendDecode,
} from './browser-frame-binary.js';

/**
 * 浏览器直播帧通道二进制化（方案 2026-11-28）：
 * 1. contracts 字节布局编解码（向量 / 往返 / 边界 / 畸形）；
 * 2. 三方实现对拍（contracts ↔ sidecar .mjs ↔ 后端运行时本地模块，防漂移）；
 * 3. handler 二进制入口：meta 暂存配对、限速同弃、能力分流、legacy 组装、畸形防御。
 */

// ---------- 1. contracts 编解码 ----------

describe('contracts browser frame binary codec (方案 2026-11-28 §5)', () => {
  it('测试向量逐字节对齐：seq=7 sid=42 jpeg=[FF D8]', () => {
    const buf = encodeBrowserFrameBinary(7, 42, Uint8Array.from([0xff, 0xd8]));
    expect(buf.length).toBe(14);
    expect(Array.from(buf.subarray(0, 12))).toEqual([
      0x00, 0x00, 0x00, 0x07,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x2a,
    ]);
    expect(Array.from(buf.subarray(12))).toEqual([0xff, 0xd8]);
  });

  it('编解码往返：空 jpeg 合法（= legacy jpeg 空串）', () => {
    const jpeg = Uint8Array.from([1, 2, 3]);
    const decoded = decodeBrowserFrameBinary(encodeBrowserFrameBinary(42, 11, jpeg));
    expect(decoded).not.toBeNull();
    expect(decoded!.seq).toBe(42);
    expect(decoded!.sessionId).toBe(11);
    expect(Array.from(decoded!.jpeg)).toEqual([1, 2, 3]);

    const empty = decodeBrowserFrameBinary(encodeBrowserFrameBinary(1, 1, new Uint8Array(0)));
    expect(empty!.jpeg.length).toBe(0);
  });

  it('边界：seq 0 / 0xFFFFFFFF；sessionId 超 u32（BIGINT 域，hi/lo 组数不依赖 BigInt）', () => {
    for (const seq of [0, 0xffffffff]) {
      expect(decodeBrowserFrameBinary(encodeBrowserFrameBinary(seq, 1, new Uint8Array([9])))!.seq).toBe(seq);
    }
    const bigSid = 2 ** 33 + 5;
    expect(decodeBrowserFrameBinary(encodeBrowserFrameBinary(1, bigSid, new Uint8Array([9])))!.sessionId).toBe(bigSid);
  });

  it('畸形：短帧 / 空 Buffer 返回 null 不抛（message 回调内抛错 = uncaughtException）', () => {
    expect(decodeBrowserFrameBinary(new ArrayBuffer(0))).toBeNull();
    expect(decodeBrowserFrameBinary(new Uint8Array(BROWSER_FRAME_BINARY_HEADER_SIZE - 1))).toBeNull();
    expect(decodeBrowserFrameBinary(new Uint8Array(4))).toBeNull();
  });
});

// ---------- 2. 三方实现对拍（contracts ↔ sidecar .mjs ↔ 后端本地） ----------

describe('sidecar / contracts / 后端本地解码器 对拍（防漂移）', () => {
  it('sidecar 编码产物被 contracts 解码器正确解开（含测试向量字节）', () => {
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);
    const fromSidecar = sidecarEncode(7, 42, jpeg);
    // 字节级一致：两份编码器对同一输入产出相同字节
    expect(Array.from(fromSidecar.subarray(0, 12))).toEqual(Array.from(encodeBrowserFrameBinary(7, 42, jpeg).subarray(0, 12)));
    const decoded = decodeBrowserFrameBinary(fromSidecar);
    expect(decoded!.seq).toBe(7);
    expect(decoded!.sessionId).toBe(42);
    expect(Array.from(decoded!.jpeg)).toEqual([0xff, 0xd8, 0xff, 0xe0]);
  });

  it('contracts 编码产物被 sidecar 解码器正确解开；大 sessionId 一致', () => {
    const bigSid = 2 ** 33 + 7;
    const fromContracts = encodeBrowserFrameBinary(0xffffffff, bigSid, Uint8Array.from([1, 2]));
    const decoded = sidecarDecode(Buffer.from(fromContracts));
    expect(decoded.seq).toBe(0xffffffff);
    expect(decoded.sessionId).toBe(bigSid);
    expect([...decoded.jpeg]).toEqual([1, 2]);
  });

  it('后端运行时本地解码器与 contracts 解码结果一致（后端 node dist 无法 require TS 源，本地持等价实现）', () => {
    expect(backendHeaderSize).toBe(BROWSER_FRAME_BINARY_HEADER_SIZE);
    for (const [seq, sid] of [[7, 42], [0xffffffff, 2 ** 33 + 7], [0, 1]] as const) {
      const bytes = Buffer.from(sidecarEncode(seq, sid, Uint8Array.from([0xaa, 0x55])));
      const viaBackend = backendDecode(bytes);
      const viaContracts = decodeBrowserFrameBinary(bytes);
      expect(viaBackend!.seq).toBe(viaContracts!.seq);
      expect(viaBackend!.sessionId).toBe(viaContracts!.sessionId);
      expect(Buffer.from(viaBackend!.jpeg).equals(Buffer.from(viaContracts!.jpeg))).toBe(true);
    }
    // 畸形输入同为 null
    expect(backendDecode(Buffer.alloc(4))).toBeNull();
    expect(backendDecode(Buffer.alloc(0))).toBeNull();
  });
});

// ---------- 3. handler 二进制入口 ----------

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 11, userId: 7, agentId: 5, executionMode: 'CLOUD', phase: 'IDLE',
    permissionLevel: 'READ_ONLY', status: 'ACTIVE',
    ...overrides,
  } as Session;
}

function socketOf(id: string): WsSocket {
  return { id, readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
}

/** registry mock：新旧两条转发通道都要可断言（含 routing 谓词）。 */
function buildHandler(overrides: { getSession?: ReturnType<typeof vi.fn> } = {}) {
  const getSession = overrides.getSession ?? vi.fn(async () => session());
  const registry = {
    isConnectionAuthorized: vi.fn(() => true),
    getUserId: vi.fn(() => null),
    closeConnection: vi.fn(),
    sendToConnection: vi.fn(),
    sendToClientTypes: vi.fn(),
    sendBrowserFrameRouted: vi.fn(),
    sendBrowserFrameBinary: vi.fn(),
    // 默认按「legacy 连接在场」语义（评审修复前的组装路径），稳态用例覆写为 false
    hasLegacyFrameTarget: vi.fn(() => true),
    // 默认按「legacy 客户端在场」语义（观看门恒放行）；零观看丢帧用例覆写为 false
    hasLegacyLiveClient: vi.fn(() => true),
    send: vi.fn(),
    register: vi.fn(),
    unregister: vi.fn(),
    subscribe: vi.fn(),
    getClientType: vi.fn(() => 'browser'),
    getDeviceId: vi.fn(() => null),
    getDeviceInfo: vi.fn(() => null),
  };
  const deps = {
    registry,
    sessionService: { getSession },
    jwtService: new JwtService('binary-spec-secret', 3_600_000, 86_400_000, 7_200_000),
    taskTerminalService: { finishExecution: vi.fn(async () => undefined) },
  } as unknown as WsHandlerDeps;
  return { handler: new StreamingWsHandler(deps), registry, getSession };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

/** runner 握手 + 用户连接就绪；返回 runner socket。 */
async function setupRunner(handler: StreamingWsHandler, registry: ReturnType<typeof buildHandler>['registry'], jwt: JwtService) {
  const runner = socketOf('r1');
  await handler.processTextMessage(runner, JSON.stringify({
    type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
  }));
  await flushMicrotasks();
  registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
  return runner;
}

describe('StreamingWsHandler 浏览器直播二进制帧（方案 2026-11-28 §6.2）', () => {
  let jwt: JwtService;
  beforeEach(() => {
    jwt = new JwtService('binary-spec-secret', 3_600_000, 86_400_000, 7_200_000);
  });

  it('runner 握手回执声明 binaryFrames 能力（旧 sidecar 忽略未知字段走 legacy）', async () => {
    const { handler, registry } = buildHandler();
    await handler.processTextMessage(socketOf('r1'), JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      type: 'connected', data: { runner: true, binaryFrames: true, watchGate: true },
    }));
  });

  it('meta 暂存 + binary 配对：meta 事件与 binary 只投 binaryOnly，组装 JSON 只投 legacyOnly（相邻入队保序）', async () => {
    const { handler, registry } = buildHandler();
    const runner = await setupRunner(handler, registry, jwt);

    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_frame_meta',
      data: { seq: 1, ts: 111, width: 1280, height: 720, pageUrl: 'https://a.com/x', cliSession: 'ui2', meta: { targetId: 'T1', deviceWidth: 1280, deviceHeight: 720, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0, offsetLeft: 0, offsetTop: 0 } },
    }));
    // meta 到达不转发（暂存）
    expect(registry.sendBrowserFrameRouted).not.toHaveBeenCalled();
    expect(registry.sendToClientTypes).not.toHaveBeenCalled();

    const jpeg = Uint8Array.from([0xde, 0xad, 0xbe, 0xef]);
    handler.processBinaryMessage(runner, Buffer.from(encodeBrowserFrameBinary(1, 11, jpeg)));

    // 顺序：meta(binaryOnly) → binary(binaryOnly) → 组装 JSON(legacyOnly)
    expect(registry.sendBrowserFrameRouted).toHaveBeenCalledTimes(2);
    const [metaCall, legacyCall] = registry.sendBrowserFrameRouted.mock.calls;
    expect(metaCall[1]).toEqual(expect.objectContaining({ type: 'browser_frame_meta', sessionId: 11, data: expect.objectContaining({ seq: 1, pageUrl: 'https://a.com/x', cliSession: 'ui2' }) }));
    expect(metaCall[3]).toBe('binaryOnly');
    expect(registry.sendBrowserFrameBinary).toHaveBeenCalledTimes(1);
    const sentBinary = registry.sendBrowserFrameBinary.mock.calls[0][1] as Buffer;
    expect(decodeBrowserFrameBinary(sentBinary)!.seq).toBe(1);
    expect(decodeBrowserFrameBinary(sentBinary)!.sessionId).toBe(11);
    expect(Array.from(decodeBrowserFrameBinary(sentBinary)!.jpeg)).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(metaCall[2]).toEqual(registry.sendBrowserFrameBinary.mock.calls[0][2], 'meta 与 binary 同目标集合');

    expect(legacyCall[1]).toEqual(expect.objectContaining({ type: 'browser_frame', sessionId: 11 }));
    const assembled = legacyCall[1].data;
    expect(assembled.seq).toBe(1);
    expect(assembled.jpeg).toBe(Buffer.from(jpeg).toString('base64'));
    expect(assembled.width).toBe(1280);
    expect(assembled.height).toBe(720);
    expect(assembled.pageUrl).toBe('https://a.com/x');
    expect(assembled.cliSession).toBe('ui2');
    expect(assembled.meta).toEqual(expect.objectContaining({ targetId: 'T1' }));
    expect(legacyCall[3]).toBe('legacyOnly');
    expect(legacyCall[2]).toEqual(registry.sendBrowserFrameBinary.mock.calls[0][2]);
  });

  it('binary 先于 meta（理论乱序）：帧仍投递，legacy 组装以 live 态兜底', async () => {
    const { handler, registry } = buildHandler();
    const runner = await setupRunner(handler, registry, jwt);
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_started', data: { width: 800, height: 600, pageUrl: 'https://a.com/', cliSession: 'ui9' },
    }));

    handler.processBinaryMessage(runner, Buffer.from(encodeBrowserFrameBinary(1, 11, Uint8Array.from([1]))));
    const legacyCall = registry.sendBrowserFrameRouted.mock.calls.find((c) => c[3] === 'legacyOnly');
    expect(legacyCall).toBeDefined();
    expect(legacyCall![1].data.width).toBe(800);
    expect(legacyCall![1].data.pageUrl).toBe('https://a.com/');
    expect(legacyCall![1].data.cliSession).toBe('ui9');
    // 无 meta → 无 meta 事件
    expect(registry.sendBrowserFrameRouted.mock.calls.filter((c) => c[3] === 'binaryOnly')).toHaveLength(0);
  });

  it('限速丢 binary 时同弃暂存 meta（同生共死，孤儿 meta 不复活）', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      const runner = await setupRunner(handler, registry, jwt);
      registry.sendBrowserFrameRouted.mockClear();
      registry.sendBrowserFrameBinary.mockClear();

      // burst 12：前 12 帧全过，第 13 帧被限速丢弃
      for (let i = 1; i <= 12; i++) {
        await handler.processTextMessage(runner, JSON.stringify({
          type: 'browser_frame_meta', data: { seq: i, ts: 1, width: 100, height: 50, pageUrl: `https://a.com/${i}`, cliSession: 'ui2' },
        }));
        handler.processBinaryMessage(runner, Buffer.from(encodeBrowserFrameBinary(i, 11, Uint8Array.from([i]))));
      }
      expect(registry.sendBrowserFrameBinary).toHaveBeenCalledTimes(12);

      // 第 13 帧：meta 暂存 + binary 被限速丢弃 → meta 事件也不转发
      await handler.processTextMessage(runner, JSON.stringify({
        type: 'browser_frame_meta', data: { seq: 13, ts: 1, width: 100, height: 50, pageUrl: 'https://a.com/13', cliSession: 'ui2' },
      }));
      handler.processBinaryMessage(runner, Buffer.from(encodeBrowserFrameBinary(13, 11, Uint8Array.from([13]))));
      expect(registry.sendBrowserFrameBinary).toHaveBeenCalledTimes(12);
      expect(registry.sendBrowserFrameRouted).toHaveBeenCalledTimes(24); // 12 × (meta + legacy)

      // 时间推进恢复后：下一帧正常（暂存 meta 已被丢弃的那条覆盖，不复活旧 meta）
      vi.setSystemTime(1_000_250);
      await handler.processTextMessage(runner, JSON.stringify({
        type: 'browser_frame_meta', data: { seq: 14, ts: 2, width: 100, height: 50, pageUrl: 'https://a.com/14', cliSession: 'ui2' },
      }));
      handler.processBinaryMessage(runner, Buffer.from(encodeBrowserFrameBinary(14, 11, Uint8Array.from([14]))));
      expect(registry.sendBrowserFrameBinary).toHaveBeenCalledTimes(13);
      const metaCall = registry.sendBrowserFrameRouted.mock.calls.filter((c) => c[3] === 'binaryOnly').at(-1);
      expect(metaCall![1].data.seq).toBe(14);
    } finally {
      vi.useRealTimers();
    }
  });

  it('畸形二进制：短帧 / 头 sid 与绑定不符 → 丢弃限频记数不抛、不断连（首条即报，后续聚合）', async () => {
    const { handler, registry } = buildHandler();
    const runner = await setupRunner(handler, registry, jwt);
    registry.sendBrowserFrameRouted.mockClear();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => handler.processBinaryMessage(runner, Buffer.alloc(4))).not.toThrow();
      expect(() => handler.processBinaryMessage(runner, Buffer.alloc(11))).not.toThrow();
      // 头 sid=99 ≠ 绑定 11
      expect(() => handler.processBinaryMessage(runner, Buffer.from(encodeBrowserFrameBinary(1, 99, Uint8Array.from([1]))))).not.toThrow();
      expect(registry.sendBrowserFrameRouted).not.toHaveBeenCalled();
      expect(registry.sendBrowserFrameBinary).not.toHaveBeenCalled();
      expect(registry.closeConnection).not.toHaveBeenCalled();
      // 畸形路径不受帧限速约束，逐帧 warn 会被坏 runner 刷满：首条即报、后续聚合（D7 计数口径）
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('binary anomaly x1'));
      // 连续 100 条时再报一次聚合
      for (let i = 0; i < 99; i++) handler.processBinaryMessage(runner, Buffer.alloc(4));
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenLastCalledWith(expect.stringContaining('x100'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('非 runner 连接发二进制：忽略不断连（含 runner_auth 未完成窗口）', async () => {
    const { handler, registry } = buildHandler();
    // 未握手的连接：runnerBindings 无此 id
    expect(() => handler.processBinaryMessage(socketOf('stray'), Buffer.from(encodeBrowserFrameBinary(1, 11, Uint8Array.from([1]))))).not.toThrow();
    expect(registry.sendBrowserFrameBinary).not.toHaveBeenCalled();
    expect(registry.closeConnection).not.toHaveBeenCalled();

    // 已 auth 的用户连接同样忽略
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const userSocket = socketOf('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'auth', token: jwt.generateToken(7, 'alice') }));
    await flushMicrotasks();
    expect(() => handler.processBinaryMessage(userSocket, Buffer.from(encodeBrowserFrameBinary(1, 11, Uint8Array.from([1]))))).not.toThrow();
    expect(registry.sendBrowserFrameBinary).not.toHaveBeenCalled();
  });

  it('meta.seq 与 binary 头不一致：整帧丢弃不做部分应用（限频记数）', async () => {
    const { handler, registry } = buildHandler();
    const runner = await setupRunner(handler, registry, jwt);
    registry.sendBrowserFrameRouted.mockClear();
    registry.sendBrowserFrameBinary.mockClear();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await handler.processTextMessage(runner, JSON.stringify({
        type: 'browser_frame_meta', data: { seq: 5, ts: 1, width: 10, height: 10, pageUrl: 'https://a.com/', cliSession: 'default' },
      }));
      handler.processBinaryMessage(runner, Buffer.from(encodeBrowserFrameBinary(6, 11, Uint8Array.from([1]))));
      expect(registry.sendBrowserFrameRouted).not.toHaveBeenCalled();
      expect(registry.sendBrowserFrameBinary).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('seq mismatch meta=5 binary=6'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('legacy JSON browser_frame（旧 sidecar）原样转发：新链路不破旧路径', async () => {
    const { handler, registry } = buildHandler();
    const runner = await setupRunner(handler, registry, jwt);
    registry.sendToClientTypes.mockClear();

    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_frame', data: { seq: 1, ts: 1, jpeg: 'xx', width: 1280, height: 720, pageUrl: 'https://legacy.com/', cliSession: 'default' },
    }));
    expect(registry.sendToClientTypes).toHaveBeenCalledWith(
      7, expect.objectContaining({ type: 'browser_frame', sessionId: 11 }),
      expect.objectContaining({ has: expect.any(Function) }),
    );
    // 旧 sidecar 的帧不走新通道
    expect(registry.sendBrowserFrameRouted).not.toHaveBeenCalled();
    expect(registry.sendBrowserFrameBinary).not.toHaveBeenCalled();
  });

  it('暂存 meta 随 stopped / runner 断开 / 新 started 清理', async () => {
    const { handler, registry } = buildHandler();
    const runner = await setupRunner(handler, registry, jwt);

    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_started', data: { width: 100, height: 50, pageUrl: 'https://a.com/', cliSession: 'default' },
    }));
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_frame_meta', data: { seq: 1, ts: 1, width: 100, height: 50, pageUrl: 'https://stale.com/', cliSession: 'ui1' },
    }));
    await handler.processTextMessage(runner, JSON.stringify({ type: 'browser_live_stopped', data: { reason: 'browser_exit' } }));
    registry.sendBrowserFrameRouted.mockClear();

    // 新一场 started 后 binary 到达：旧 meta 已清，组装不用 stale.com
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_started', data: { width: 100, height: 50, pageUrl: 'https://fresh.com/', cliSession: 'default' },
    }));
    handler.processBinaryMessage(runner, Buffer.from(encodeBrowserFrameBinary(1, 11, Uint8Array.from([1]))));
    const legacyCall = registry.sendBrowserFrameRouted.mock.calls.find((c) => c[3] === 'legacyOnly');
    expect(legacyCall![1].data.pageUrl).toBe('https://fresh.com/');
  });
});

// ---------- 4. registry 能力分流（真实 registry 实例） ----------

describe('StreamingWsRegistry 直播帧能力分流（方案 2026-11-28 §6.2）', () => {
  it('binaryOnly 只投声明连接、legacyOnly 只投未声明连接；同 user 混连各取所需', () => {
    const registry = new StreamingWsRegistry(10);
    try {
      const binaryConn = socketOf('ws-new');
      const legacyConn = socketOf('ws-old');
      registry.register(binaryConn, 7, 'electron', undefined, true, null, undefined, null, true);
      registry.register(legacyConn, 7, 'browser');

      const clientTypes = new Set(['electron', 'browser', 'android']);
      registry.sendBrowserFrameRouted(7, { type: 'browser_frame_meta', sessionId: 11, data: { seq: 1 } }, clientTypes, 'binaryOnly');
      registry.sendBrowserFrameBinary(7, Buffer.from(encodeBrowserFrameBinary(1, 11, Uint8Array.from([9]))), clientTypes);
      registry.sendBrowserFrameRouted(7, { type: 'browser_frame', sessionId: 11, data: { seq: 1, jpeg: 'gg==' } }, clientTypes, 'legacyOnly');

      // 新客户端：meta 事件 + 二进制字节，无组装 JSON
      expect(binaryConn.send).toHaveBeenCalledTimes(2);
      expect(JSON.parse(binaryConn.send.mock.calls[0][0] as string).type).toBe('browser_frame_meta');
      expect(Buffer.isBuffer(binaryConn.send.mock.calls[1][0])).toBe(true);
      expect(decodeBrowserFrameBinary(binaryConn.send.mock.calls[1][0] as Buffer)!.seq).toBe(1);
      // 旧客户端：只有组装 JSON（unknown 类型 meta 不下发、二进制不下发）
      expect(legacyConn.send).toHaveBeenCalledTimes(1);
      const legacyFrame = JSON.parse(legacyConn.send.mock.calls[0][0] as string);
      expect(legacyFrame.type).toBe('browser_frame');
      expect(legacyFrame.data.jpeg).toBe('gg==');
    } finally {
      registry.shutdown();
    }
  });

  it('同 flush 周期相邻入队保序：binary 连接先 meta 后 binary（wire 序）', () => {
    const registry = new StreamingWsRegistry(10);
    try {
      const binaryConn = socketOf('ws-new');
      registry.register(binaryConn, 7, 'electron', undefined, true, null, undefined, null, true);
      const clientTypes = new Set(['electron']);
      registry.sendBrowserFrameRouted(7, { type: 'browser_frame_meta', sessionId: 11, data: { seq: 1 } }, clientTypes, 'binaryOnly');
      registry.sendBrowserFrameBinary(7, Buffer.from(encodeBrowserFrameBinary(1, 11, Uint8Array.from([9]))), clientTypes);
      const [first, second] = binaryConn.send.mock.calls;
      expect(JSON.parse(first[0] as string).type).toBe('browser_frame_meta');
      expect(Buffer.isBuffer(second[0])).toBe(true);
    } finally {
      registry.shutdown();
    }
  });

  it('isBinaryFrameCapable 缺省 false（旧客户端）；重注册覆盖能力位', () => {
    const registry = new StreamingWsRegistry(10);
    try {
      const conn = socketOf('ws-1');
      registry.register(conn, 7, 'electron');
      expect(registry.isBinaryFrameCapable(conn)).toBe(false);
      registry.register(conn, 7, 'electron', undefined, true, null, undefined, null, true);
      expect(registry.isBinaryFrameCapable(conn)).toBe(true);
      registry.unregister(conn);
      expect(registry.isBinaryFrameCapable(conn)).toBe(false);
    } finally {
      registry.shutdown();
    }
  });
});

// ---------- 评审修复回归（P1-1 / P2-4） ----------

describe('浏览器直播二进制帧评审修复回归', () => {
  let jwt: JwtService;
  beforeEach(() => {
    jwt = new JwtService('binary-spec-secret', 3_600_000, 86_400_000, 7_200_000);
  });

  it('稳态无 legacy 连接：跳过组装与入队（§9 零重编码）；legacy 连接接入后恢复组装', async () => {
    const { handler, registry } = buildHandler();
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    registry.hasLegacyFrameTarget = vi.fn(() => false);
    const runner = socketOf('r1');
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();

    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_frame_meta', data: { seq: 1, ts: 1, width: 100, height: 50, pageUrl: 'https://a.com/', cliSession: 'default' },
    }));
    handler.processBinaryMessage(runner, Buffer.from(encodeBrowserFrameBinary(1, 11, Uint8Array.from([1]))));
    // 只有 meta 事件 + binary 直发，无 legacy 组装（base64 编码白付的稳态成本被跳过）
    expect(registry.sendBrowserFrameBinary).toHaveBeenCalledTimes(1);
    const routedTypes = registry.sendBrowserFrameRouted.mock.calls.map((c) => c[3]);
    expect(routedTypes).toEqual(['binaryOnly']);
    expect(registry.hasLegacyFrameTarget).toHaveBeenCalledWith(7, expect.objectContaining({ has: expect.any(Function) }));

    // legacy 连接接入（客户端刷新为旧版 / APK 滞后）：恢复组装。第二帧未发 meta →
    // 无 meta 事件（binary 先于 meta 的兜底路径），投递为 binary + legacy 组装
    (registry.hasLegacyFrameTarget as ReturnType<typeof vi.fn>).mockReturnValue(true);
    handler.processBinaryMessage(runner, Buffer.from(encodeBrowserFrameBinary(2, 11, Uint8Array.from([2]))));
    const routedTypes2 = registry.sendBrowserFrameRouted.mock.calls.map((c) => c[3]);
    expect(routedTypes2).toEqual(['binaryOnly', 'legacyOnly']);
    const legacyCall = registry.sendBrowserFrameRouted.mock.calls.find((c) => c[3] === 'legacyOnly')!;
    expect(legacyCall[1].data.seq).toBe(2);
    expect(legacyCall[1].data.jpeg).toBe(Buffer.from([2]).toString('base64'));
  });

  it('多会话并行直播：两 runner 交错 meta/binary，各自路由不串台（同一用户连接视角）', async () => {
    const getSession = vi.fn(async (id: number) => session({ id, userId: 7 }));
    const { handler, registry } = buildHandler({ getSession });
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    registry.hasLegacyFrameTarget.mockReturnValue(false);

    const runnerA = socketOf('rA');
    const runnerB = socketOf('rB');
    await handler.processTextMessage(runnerA, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await handler.processTextMessage(runnerB, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 12,
    }));
    await flushMicrotasks();

    // 交错：A meta → B meta → B binary → A binary（同 seq 值跨会话重叠，头 sid 区分）
    await handler.processTextMessage(runnerA, JSON.stringify({
      type: 'browser_frame_meta', data: { seq: 1, ts: 1, width: 100, height: 50, pageUrl: 'https://a.com/', cliSession: 'main' },
    }));
    await handler.processTextMessage(runnerB, JSON.stringify({
      type: 'browser_frame_meta', data: { seq: 1, ts: 1, width: 200, height: 60, pageUrl: 'https://b.com/', cliSession: 'side' },
    }));
    handler.processBinaryMessage(runnerB, Buffer.from(encodeBrowserFrameBinary(1, 12, Uint8Array.from([0xbb]))));
    handler.processBinaryMessage(runnerA, Buffer.from(encodeBrowserFrameBinary(1, 11, Uint8Array.from([0xaa]))));

    // 各帧头 sid 与各自 runner 绑定一致：投递均按所属 userId/session 区分，无串台丢弃
    expect(registry.sendBrowserFrameBinary).toHaveBeenCalledTimes(2);
    const binaries = registry.sendBrowserFrameBinary.mock.calls.map((c) => decodeBrowserFrameBinary(c[1] as Buffer)!);
    expect(binaries.map((b) => b.sessionId).sort((a, b) => a - b)).toEqual([11, 12]);
    const metaBySessionId = new Map(registry.sendBrowserFrameRouted.mock.calls
      .filter((c) => c[3] === 'binaryOnly')
      .map((c) => [c[1].sessionId as number, c[1].data]));
    expect(metaBySessionId.size).toBe(2);
    expect(metaBySessionId.get(11)).toEqual(expect.objectContaining({ seq: 1, pageUrl: 'https://a.com/', cliSession: 'main' }));
    expect(metaBySessionId.get(12)).toEqual(expect.objectContaining({ seq: 1, pageUrl: 'https://b.com/', cliSession: 'side' }));
  });

  it('A 层下发门：零观看（无 legacy 在场）时 meta 与 binary 同 gate，全部不入队', async () => {
    const { handler, registry } = buildHandler();
    registry.hasLegacyLiveClient.mockReturnValue(false); // 全端已声明 watchIntent、无人观看
    const runner = await setupRunner(handler, registry, jwt);

    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_frame_meta',
      data: { seq: 1, ts: 111, width: 1280, height: 720, pageUrl: 'https://a.com/x', cliSession: 'ui2' },
    }));
    handler.processBinaryMessage(runner, Buffer.from(encodeBrowserFrameBinary(1, 11, Uint8Array.from([0xde, 0xad]))));

    expect(registry.sendBrowserFrameRouted).not.toHaveBeenCalled();
    expect(registry.sendBrowserFrameBinary).not.toHaveBeenCalled();
    // 控制帧不过门：started 照发（chip 与直播态永远准确）
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_started', data: { width: 0, height: 0 },
    }));
    expect(registry.sendToClientTypes).toHaveBeenCalledWith(
      7, expect.objectContaining({ type: 'browser_live_started', sessionId: 11 }),
      expect.objectContaining({ has: expect.any(Function) }),
    );
  });
});
