import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { StreamingWsHandler, type WsHandlerDeps } from './streaming-ws-handler.js';
import type { Session } from '../../domain/types.js';
import type { WsSocket } from './streaming-ws-registry.js';
import { WS_OPEN } from './streaming-ws-registry.js';
import { JwtService } from '../../crypto/jwt.service.js';

/**
 * 浏览器直播按需推流（方案 2026-11-28 §3/§4.1/§4.3 + §12）：
 * 观看意图记账、A 层下发门、legacy 在场恒推（关键回归）、8s 挂起迟滞、
 * runner connected 挂起态对齐（R2）、断连清账。
 */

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

function buildHandler(overrides: { legacyLiveClient?: boolean } = {}) {
  const getSession = vi.fn(async () => session());
  const registry = {
    isConnectionAuthorized: vi.fn(() => true),
    getUserId: vi.fn(() => null),
    closeConnection: vi.fn(),
    sendToConnection: vi.fn(),
    sendToClientTypes: vi.fn(),
    send: vi.fn(),
    register: vi.fn(),
    unregister: vi.fn(),
    subscribe: vi.fn(),
    getClientType: vi.fn(() => 'browser'),
    getDeviceId: vi.fn(() => null),
    getDeviceInfo: vi.fn(() => null),
    failAllForSocket: vi.fn(),
    // 用户连接断开路径（afterConnectionClosed）所需
    getEmbedSessionsForConnection: vi.fn(() => []),
    hasDeviceConnection: vi.fn(() => true),
    hasLocalClientConnection: vi.fn(() => true),
    // 默认 false = 全部连接都声明了 watchIntent（新客户端稳态），门按观看记账判定；
    // legacy 在场用例覆写为 true
    hasLegacyLiveClient: vi.fn(() => overrides.legacyLiveClient ?? false),
  };
  const deps = {
    registry,
    sessionService: { getSession },
    jwtService: new JwtService('watch-spec-secret', 3_600_000, 86_400_000, 7_200_000),
    taskTerminalService: { finishExecution: vi.fn(async () => undefined) },
    // 用户连接断开路径（afterConnectionClosed）所需
    localToolSessionRegistry: { failAllForSocket: vi.fn(), failAllForUser: vi.fn(), failAllForDevice: vi.fn() },
  } as unknown as WsHandlerDeps;
  const handler = new StreamingWsHandler(deps);
  return { handler, registry, getSession };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

/** runner 握手（零观看，回执后紧跟 suspend=true 对齐）；用户侧 getUserId 按 socket id 区分。 */
async function setupRunnerWithUser(handler: StreamingWsHandler, registry: ReturnType<typeof buildHandler>['registry'], jwt: JwtService) {
  const runner = socketOf('r1');
  await handler.processTextMessage(runner, JSON.stringify({
    type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
  }));
  await flushMicrotasks();
  registry.getUserId.mockImplementation((s: { id: string }) => (s.id === 'r1' ? null : 7));
  return runner;
}

async function declareWatch(handler: StreamingWsHandler, socketId: string, watch: boolean): Promise<void> {
  await handler.processTextMessage(socketOf(socketId), JSON.stringify({
    type: 'browser_live_watch', sessionId: 11, data: { watch },
  }));
  await flushMicrotasks();
}

describe('StreamingWsHandler 按需推流（browser_live_watch / suspend）', () => {
  let jwt: JwtService;
  beforeEach(() => {
    jwt = new JwtService('watch-spec-secret', 3_600_000, 86_400_000, 7_200_000);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.mocked(console.warn).mockRestore();
  });

  it('watch 声明解除 A 层门：观看中帧照发，清账后帧被丢', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      const runner = await setupRunnerWithUser(handler, registry, jwt);
      const frame = () => handler.processTextMessage(runner, JSON.stringify({
        type: 'browser_frame', data: { seq: 1, ts: 1, jpeg: 'xx', width: 1280, height: 720 },
      }));

      // 零观看：帧被 A 层门丢弃（不下发、不限速白耗）
      await frame();
      expect(registry.sendToClientTypes).not.toHaveBeenCalled();

      // 声明观看（幂等两次）：帧恢复下发
      await declareWatch(handler, 'u1', true);
      await declareWatch(handler, 'u1', true);
      await frame();
      expect(registry.sendToClientTypes).toHaveBeenCalledTimes(1);
      expect(registry.sendToClientTypes).toHaveBeenCalledWith(
        7, expect.objectContaining({ type: 'browser_frame', sessionId: 11 }),
        expect.objectContaining({ has: expect.any(Function) }),
      );

      // 清账：门重新生效
      await declareWatch(handler, 'u1', false);
      registry.sendToClientTypes.mockClear();
      await frame();
      expect(registry.sendToClientTypes).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('legacy 客户端（未声明 watchIntent）在场：零观看也不丢帧不挂起（关键回归）', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler({ legacyLiveClient: true });
      const runner = await setupRunnerWithUser(handler, registry, jwt);

      await handler.processTextMessage(runner, JSON.stringify({
        type: 'browser_frame', data: { seq: 1, jpeg: 'xx' },
      }));
      expect(registry.sendToClientTypes).toHaveBeenCalledTimes(1);

      // 迟滞到期也不挂起：legacy 在场恒视为观看
      vi.advanceTimersByTime(20_000);
      await flushMicrotasks();
      const suspendCalls = registry.sendToConnection.mock.calls
        .filter((c) => (c[1] as { type?: string }).type === 'browser_live_suspend');
      expect(suspendCalls).toHaveLength(1); // 仅 connected 时的对齐帧（suspend=true），无后续翻转
    } finally {
      vi.useRealTimers();
    }
  });

  it('非属主的 watch 帧回 error 且不入账（与 stop 同口径）', async () => {
    const { handler, registry, getSession } = buildHandler();
    getSession.mockResolvedValue(session({ userId: 8 }));
    registry.getUserId.mockReturnValue(7);
    await handler.processTextMessage(socketOf('u1'), JSON.stringify({
      type: 'browser_live_watch', sessionId: 11, data: { watch: true },
    }));
    await flushMicrotasks();
    expect(registry.send).toHaveBeenCalledWith(7, expect.objectContaining({
      type: 'error', sessionId: 11,
    }));
  });

  it('watch 帧按连接限速（1/s + burst 5）：属主查库只在放行的帧上发生', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, getSession } = buildHandler();
      registryGetUserIdSeven(handler);
      for (let i = 0; i < 8; i++) {
        await handler.processTextMessage(socketOf('u-same'), JSON.stringify({
          type: 'browser_live_watch', sessionId: 11, data: { watch: true },
        }));
        await flushMicrotasks();
      }
      // burst 5（按连接）：同一连接前 5 条放行查库，第 6-8 条被限速拦截
      expect(getSession).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('迟滞 8s：归零后到期挂起，恢复立即 resume，迟滞窗口内恢复不挂起', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      const runner = await setupRunnerWithUser(handler, registry, jwt);
      const suspendFrames = () => registry.sendToConnection.mock.calls
        .filter((c) => c[0] === runner && (c[1] as { type?: string }).type === 'browser_live_suspend')
        .map((c) => (c[1] as { data: { suspend: boolean } }).data.suspend);

      await declareWatch(handler, 'u1', true);
      // 序列：接入时零观看对齐 suspend=true（R2）→ 声明观看立即 suspend=false
      expect(suspendFrames()).toEqual([true, false]);

      await declareWatch(handler, 'u1', false);
      vi.advanceTimersByTime(4_000);
      await flushMicrotasks();
      await declareWatch(handler, 'u1', true); // 迟滞窗口内恢复：取消定时器，不挂起
      vi.advanceTimersByTime(20_000);
      await flushMicrotasks();
      expect(suspendFrames()).toEqual([true, false]);

      await declareWatch(handler, 'u1', false);
      vi.advanceTimersByTime(8_000);
      await flushMicrotasks();
      expect(suspendFrames()).toEqual([true, false, true]); // 8s 到期挂起

      await declareWatch(handler, 'u1', true);
      expect(suspendFrames()).toEqual([true, false, true, false]); // 恢复无迟滞
    } finally {
      vi.useRealTimers();
    }
  });

  it('观看端断线清账 → 迟滞到期挂起（WS 断开即自动清账兜底）', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      const runner = await setupRunnerWithUser(handler, registry, jwt);
      await declareWatch(handler, 'u1', true);
      const suspendTrueCount = () => registry.sendToConnection.mock.calls
        .filter((c) => c[0] === runner && (c[1] as { data?: { suspend?: boolean } })?.data?.suspend === true).length;
      const beforeClose = suspendTrueCount(); // 接入对齐帧（零观看 → true）

      const watcher = socketOf('u1');
      registry.getUserId.mockImplementation((s: { id: string }) => (s.id === 'u1' ? 7 : null));
      handler.afterConnectionClosed(watcher);
      await flushMicrotasks();

      vi.advanceTimersByTime(8_000);
      await flushMicrotasks();
      expect(suspendTrueCount()).toBe(beforeClose + 1); // 断线清账 → 迟滞到期挂起
    } finally {
      vi.useRealTimers();
    }
  });

  it('runner connected 状态对齐（R2）：有观看 → suspend=false；零观看 → suspend=true', async () => {
    const { handler, registry } = buildHandler();
    // 有观看：先声明（runner 未接入时记账照收），runner 接入后对齐 suspend=false
    registry.getUserId.mockReturnValue(7);
    await declareWatch(handler, 'u1', true);
    registry.getUserId.mockReturnValue(null);
    const runner = socketOf('r1');
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenLastCalledWith(runner, { type: 'browser_live_suspend', data: { suspend: false } });
  });

  it('runner 断开清观看槽状态机：重连按当前观看态重新对齐', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      const runner = await setupRunnerWithUser(handler, registry, jwt);
      await declareWatch(handler, 'u1', true);

      // runner 断开（sidecar 瞬断）：状态机清零
      handler.afterConnectionClosed(runner);
      await flushMicrotasks();
      registry.sendToConnection.mockClear();

      // 重连（新连接同名）：有观看 → 对齐 suspend=false
      const fresh = socketOf('r2');
      registry.getUserId.mockImplementation((s: { id: string }) => (s.id === 'r2' ? null : 7));
      await handler.processTextMessage(fresh, JSON.stringify({
        type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
      }));
      await flushMicrotasks();
      expect(registry.sendToConnection).toHaveBeenLastCalledWith(fresh, { type: 'browser_live_suspend', data: { suspend: false } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('浏览器重启（同连接 stopped→started）：观看槽状态机重新武装，观看者仍在线时立即 resume', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      const runner = await setupRunnerWithUser(handler, registry, jwt);
      await declareWatch(handler, 'u1', true);
      const suspendToRunner = () => registry.sendToConnection.mock.calls
        .filter((c) => c[0] === runner && (c[1] as { type?: string }).type === 'browser_live_suspend')
        .map((c) => (c[1] as { data: { suspend: boolean } }).data.suspend);
      expect(suspendToRunner()).toEqual([true, false]);

      // 浏览器关闭：第一场结束，runner 连接仍在（sidecar 进程未退出）
      await handler.processTextMessage(runner, JSON.stringify({
        type: 'browser_live_stopped', data: { reason: 'browser_exit' },
      }));
      // 浏览器重开：同一连接上补发 started（不重新 runner_auth）
      registry.sendToConnection.mockClear();
      await handler.processTextMessage(runner, JSON.stringify({
        type: 'browser_live_started',
        data: { width: 0, height: 0, pageUrl: 'about:blank', cliSession: 'default', control: true },
      }));
      // 观看者仍在线 → started 即对齐 suspend=false；丢掉这条，sidecar 永不采集，
      // 直播 Tab 永久停留在「等待 Agent 打开浏览器…」（2026-11-30 会话 1351 实况）
      expect(suspendToRunner()).toEqual([false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('本场 stopped 后（新一场尚未开播）的观看声明不向 runner 发 suspend：留待下一场 started 重新对齐', async () => {
    const { handler, registry } = buildHandler();
    const runner = await setupRunnerWithUser(handler, registry, jwt);
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_stopped', data: { reason: 'browser_exit' },
    }));
    registry.sendToConnection.mockClear();
    const gateBefore = (handler as unknown as { liveWatchGateSessions: Set<number> }).liveWatchGateSessions.has(11);

    await declareWatch(handler, 'u1', true);
    await declareWatch(handler, 'u1', false);
    // 没有浏览器在跑：不产生任何 suspend 帧（无意义的下发），能力标记随本场终态清理，
    // 等下一场 started 由 alignRunnerSuspendState 重新武装
    expect(gateBefore).toBe(false);
    expect(registry.sendToConnection).not.toHaveBeenCalled();
  });

  it('浏览器重启后新声明的观看仍能触发 resume（能力标记不被本场 stopped 清掉）', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      const runner = await setupRunnerWithUser(handler, registry, jwt);
      const suspendToRunner = () => registry.sendToConnection.mock.calls
        .filter((c) => c[0] === runner && (c[1] as { type?: string }).type === 'browser_live_suspend')
        .map((c) => (c[1] as { data: { suspend: boolean } }).data.suspend);

      await handler.processTextMessage(runner, JSON.stringify({
        type: 'browser_live_stopped', data: { reason: 'browser_exit' },
      }));
      await handler.processTextMessage(runner, JSON.stringify({
        type: 'browser_live_started', data: { pageUrl: 'about:blank', cliSession: 'default' },
      }));
      expect(suspendToRunner()).toEqual([true, true]); // auth 对齐 + 新一场零观看对齐

      // 新观看者在本场开始后才打开 Tab：必须能立刻恢复采集
      await declareWatch(handler, 'u2', true);
      expect(suspendToRunner().at(-1)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** 便捷：全部 socket 视为已认证用户 7（限速用例用独立连接模拟多连接）。 */
function registryGetUserIdSeven(handler: StreamingWsHandler): void {
  const deps = (handler as unknown as { deps: { registry: { getUserId: ReturnType<typeof vi.fn> } } }).deps;
  deps.registry.getUserId.mockReturnValue(7);
}

describe('StreamingWsHandler 按需推流：legacy 直播端接入重估（评审 P1-3）', () => {
  let jwt: JwtService;
  beforeEach(() => {
    jwt = new JwtService('watch-spec-secret', 3_600_000, 86_400_000, 7_200_000);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.mocked(console.warn).mockRestore();
  });

  it('挂起后旧客户端（未声明 watchIntent）接入：立即 resume——旧客户端无 watch 帧，不重估则黑屏无法自愈', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      const runner = await setupRunnerWithUser(handler, registry, jwt);
      await declareWatch(handler, 'u1', true);
      await declareWatch(handler, 'u1', false);
      vi.advanceTimersByTime(8_000);
      await flushMicrotasks();
      const sentSuspend = (suspend: boolean) => registry.sendToConnection.mock.calls.some((c) =>
        c[0] === runner && (c[1] as { data?: { suspend?: boolean } })?.data?.suspend === suspend);
      expect(sentSuspend(true)).toBe(true); // 已挂起

      // 旧客户端 auth 接入（auth 帧不带 watchIntent）：legacy 在场恒视为观看 → 立即 resume
      registry.getUserId.mockImplementation((s: { id: string }) => (s.id === 'legacy' || s.id === 'r1' ? null : 7));
      await handler.processTextMessage(socketOf('legacy'), JSON.stringify({
        type: 'auth', token: jwt.generateToken(7, 'alice'), client: 'browser',
      }));
      await flushMicrotasks();
      expect(sentSuspend(false)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('声明 watchIntent 的客户端接入不触发 legacy 重估（观看仍由声明驱动）', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      const runner = await setupRunnerWithUser(handler, registry, jwt);
      await declareWatch(handler, 'u1', false);
      vi.advanceTimersByTime(8_000);
      await flushMicrotasks();

      // 新客户端（带 watchIntent）auth 接入：不构成观看，不 resume
      registry.getUserId.mockImplementation((s: { id: string }) => (s.id === 'modern' || s.id === 'r1' ? null : 7));
      await handler.processTextMessage(socketOf('modern'), JSON.stringify({
        type: 'auth', token: jwt.generateToken(7, 'alice'), client: 'browser', watchIntent: true,
      }));
      await flushMicrotasks();
      const resumeSent = registry.sendToConnection.mock.calls.some((c) =>
        c[0] === runner && (c[1] as { data?: { suspend?: boolean } })?.data?.suspend === false);
      expect(resumeSent).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
