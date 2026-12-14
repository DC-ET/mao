import { describe, expect, it, vi, beforeEach } from 'vitest';
import { StreamingWsHandler, type WsHandlerDeps } from './streaming-ws-handler.js';
import type { Session } from '../../domain/types.js';
import type { WsSocket } from './streaming-ws-registry.js';
import { WS_OPEN } from './streaming-ws-registry.js';
import { JwtService } from '../../crypto/jwt.service.js';

/**
 * 浏览器直播 runner 接入（方案 2026-11-20 v2 §4.2 / D9）：
 * runner_auth 握手校验矩阵、帧转发与限速、停止下行、断开兜底合成 stopped。
 */

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 11, userId: 7, agentId: 5, executionMode: 'CLOUD', phase: 'IDLE',
    permissionLevel: 'READ_ONLY', status: 'ACTIVE',
    ...overrides,
  } as Session;
}

function runnerSocket(id: string): WsSocket {
  return { id, readyState: WS_OPEN, send: vi.fn(), close: vi.fn() };
}

function buildHandler(overrides: {
  getSession?: ReturnType<typeof vi.fn>;
} = {}) {
  const getSession = overrides.getSession ?? vi.fn(async () => session());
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
    // 默认按「legacy 客户端在场」语义（观看门恒放行，保持今天行为）；按需推流用例覆写为 false
    hasLegacyLiveClient: vi.fn(() => true),
  };
  const deps = {
    registry,
    sessionService: { getSession },
    jwtService: new JwtService('runner-spec-secret', 3_600_000, 86_400_000, 7_200_000),
    taskTerminalService: { finishExecution: vi.fn(async () => undefined) },
  } as unknown as WsHandlerDeps;
  const handler = new StreamingWsHandler(deps);
  return { handler, registry, getSession };
}

async function flushMicrotasks(): Promise<void> {
  // 只冲微任务队列：不碰 setImmediate——fake timers（限速用例）会把它打桩挂起。
  // browser_live_input 走按连接 FIFO（审计 2026-11-28 问题 3），多批排队时微任务
  // 链深 ~ 每批 3-4 跳，固定两跳不够——循环排空（上限 100 跳，链深远低于此）
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

describe('StreamingWsHandler runner (browser live)', () => {
  let jwt: JwtService;
  beforeEach(() => {
    jwt = new JwtService('runner-spec-secret', 3_600_000, 86_400_000, 7_200_000);
  });

  it('runnerAuthBindsRunnerForOwnedCloudSession', async () => {
    const { handler, registry } = buildHandler();
    const socket = runnerSocket('r1');
    await handler.processTextMessage(socket, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    expect(registry.closeConnection).not.toHaveBeenCalled();
    expect(registry.sendToConnection).toHaveBeenCalledWith(socket, expect.objectContaining({
      type: 'connected', sessionId: 11, data: { runner: true, binaryFrames: true, watchGate: true },
    }));
  });

  it('runnerAuthRejectsAccessTokenAndInvalidToken', async () => {
    const { handler, registry } = buildHandler();
    // access token 不能伪装 runner：直播 token 必须是 shell 短效 JWT
    await handler.processTextMessage(runnerSocket('r1'), JSON.stringify({
      type: 'runner_auth', token: jwt.generateToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    expect(registry.closeConnection).toHaveBeenCalledWith(expect.anything(), 'Runner token must be a shell token');

    await handler.processTextMessage(runnerSocket('r2'), JSON.stringify({
      type: 'runner_auth', token: 'not-a-jwt', sessionId: 11,
    }));
    await flushMicrotasks();
    expect(registry.closeConnection).toHaveBeenCalledWith(expect.anything(), 'Invalid runner token');
  });

  it('runnerAuthRejectsForeignSessionAndLocalMode', async () => {
    const foreign = buildHandler({ getSession: vi.fn(async () => session({ userId: 8 })) });
    await foreign.handler.processTextMessage(runnerSocket('r1'), JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    expect(foreign.registry.closeConnection).toHaveBeenCalledWith(expect.anything(), 'Runner session not owned');

    const local = buildHandler({ getSession: vi.fn(async () => session({ executionMode: 'LOCAL' })) });
    await local.handler.processTextMessage(runnerSocket('r2'), JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    expect(local.registry.closeConnection).toHaveBeenCalledWith(expect.anything(), 'Runner only for CLOUD sessions');
  });

  it('runnerAuthReplacementKicksPreviousConnection', async () => {
    const { handler, registry } = buildHandler();
    const first = runnerSocket('r1');
    const second = runnerSocket('r2');
    const token = jwt.generateShellToken(7, 'alice');
    await handler.processTextMessage(first, JSON.stringify({ type: 'runner_auth', token, sessionId: 11 }));
    await flushMicrotasks();
    await handler.processTextMessage(second, JSON.stringify({ type: 'runner_auth', token, sessionId: 11 }));
    await flushMicrotasks();
    expect(registry.closeConnection).toHaveBeenCalledWith(first, 'Replaced by new runner');
    expect(registry.sendToConnection).toHaveBeenCalledWith(second, expect.objectContaining({ type: 'connected' }));
    // 重连状态对齐（按需推流 §12.2 R2）：connected 之后紧跟按当前有效观看态的挂起同步
    //（本 spec 的 registry 桩默认 legacy 客户端在场 → 恒视为观看 → suspend=false）
    expect(registry.sendToConnection).toHaveBeenLastCalledWith(second, { type: 'browser_live_suspend', data: { suspend: false } });
  });

  it('forwardsFramesToElectronBrowserAndAndroid', async () => {
    const { handler, registry } = buildHandler();
    const socket = runnerSocket('r1');
    await handler.processTextMessage(socket, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    registry.sendToClientTypes.mockClear();

    await handler.processTextMessage(socket, JSON.stringify({
      type: 'browser_frame', data: { seq: 1, ts: 1, jpeg: 'xx', width: 1280, height: 720 },
    }));
    expect(registry.sendToClientTypes).toHaveBeenCalledWith(
      7, expect.objectContaining({ type: 'browser_frame', sessionId: 11 }),
      expect.objectContaining({ has: expect.any(Function) }),
    );
    const clientTypes = registry.sendToClientTypes.mock.calls[0][2] as Set<string>;
    // 三端观看矩阵：electron（画中画/Tab）+ browser（Web Tab）+ android（WebView 内同构 Web 链路）
    expect(clientTypes.has('electron')).toBe(true);
    expect(clientTypes.has('browser')).toBe(true);
    expect(clientTypes.has('android')).toBe(true);
  });

  it('rateLimitsBrowserFramesPerSession', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      const socket = runnerSocket('r1');
      await handler.processTextMessage(socket, JSON.stringify({
        type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
      }));
      await flushMicrotasks();
      registry.sendToClientTypes.mockClear();

      // 突发 12 帧全过（burst=12），第 13 帧同毫秒内被限速丢弃
      for (let i = 0; i < 12; i++) {
        await handler.processTextMessage(socket, JSON.stringify({
          type: 'browser_frame', data: { seq: i, jpeg: 'x' },
        }));
      }
      expect(registry.sendToClientTypes).toHaveBeenCalledTimes(12);
      await handler.processTextMessage(socket, JSON.stringify({
        type: 'browser_frame', data: { seq: 99, jpeg: 'x' },
      }));
      expect(registry.sendToClientTypes).toHaveBeenCalledTimes(12);
      // 时间推进 250ms（rate 6/s → 补 1.5 个令牌）后恢复
      vi.setSystemTime(1_000_250);
      await handler.processTextMessage(socket, JSON.stringify({
        type: 'browser_frame', data: { seq: 100, jpeg: 'x' },
      }));
      expect(registry.sendToClientTypes).toHaveBeenCalledTimes(13);
    } finally {
      vi.useRealTimers();
    }
  });

  it('disconnectWithoutStoppedSynthesizesRunnerExit', async () => {
    const { handler, registry } = buildHandler();
    const socket = runnerSocket('r1');
    await handler.processTextMessage(socket, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    registry.sendToClientTypes.mockClear();

    handler.afterConnectionClosed(socket);
    expect(registry.sendToClientTypes).toHaveBeenCalledWith(
      7, expect.objectContaining({
        type: 'browser_live_stopped', sessionId: 11, data: { reason: 'runner_exit' },
      }), expect.anything(),
    );
    // 断开后再来的帧不再转发（连接未注册）
    await handler.processTextMessage(socket, JSON.stringify({ type: 'browser_frame', data: { seq: 1 } }));
    expect(registry.sendToClientTypes).toHaveBeenCalledTimes(1);
  });

  it('sidecarStoppedSuppressesSyntheticRunnerExitOnDisconnect', async () => {
    const { handler, registry } = buildHandler();
    const socket = runnerSocket('r1');
    await handler.processTextMessage(socket, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    registry.sendToClientTypes.mockClear();

    await handler.processTextMessage(socket, JSON.stringify({
      type: 'browser_live_stopped', data: { reason: 'browser_exit' },
    }));
    expect(registry.sendToClientTypes).toHaveBeenCalledTimes(1);
    handler.afterConnectionClosed(socket);
    // sidecar 已发过 stopped：断开不再合成 runner_exit，客户端不收重复收窗
    expect(registry.sendToClientTypes).toHaveBeenCalledTimes(1);
  });

  it('userBrowserLiveStopIsForwardedToRunner', async () => {
    const { handler, registry } = buildHandler();
    // 同一 handler 实例：runner 连接（getUserId 为 null）+ 用户连接（auth 后注册）
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const runner = runnerSocket('r1');
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();

    const userSocket = runnerSocket('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    registry.sendToConnection.mockClear();
    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'browser_live_stop', sessionId: 11 }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(runner, { type: 'browser_live_stop', data: { reason: 'user_stop' } });
  });

  it('browserLiveStopWithoutRunnerAnswersStoppedDirectly', async () => {
    const { handler, registry } = buildHandler();
    registry.getUserId.mockReturnValue(7);
    const socket = runnerSocket('user-1');
    await handler.processTextMessage(socket, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    registry.sendToClientTypes.mockClear();
    await handler.processTextMessage(socket, JSON.stringify({ type: 'browser_live_stop', sessionId: 11 }));
    await flushMicrotasks();
    expect(registry.sendToClientTypes).toHaveBeenCalledWith(
      7, expect.objectContaining({
        type: 'browser_live_stopped', sessionId: 11, data: { reason: 'user_stop' },
      }), expect.anything(),
    );
  });

  it('sessionTerminalNotifiesRunnerStopWithSessionEndReason', async () => {
    const { handler, registry } = buildHandler();
    const socket = runnerSocket('r1');
    await handler.processTextMessage(socket, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    registry.sendToConnection.mockClear();

    // 终态钩子在三个 finisher 中调用；这里直接驱动私有方法验证下行帧形状
    (handler as unknown as { notifyRunnerStop(sessionId: number): void }).notifyRunnerStop(11);
    expect(registry.sendToConnection).toHaveBeenCalledWith(socket, {
      type: 'browser_live_stop', data: { reason: 'session_end' },
    });
  });

  it('subscribeReplaysOngoingLiveStateForReconnectingClients', async () => {
    const { handler, registry } = buildHandler();
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));

    // runner 直播中：started + 一帧（pageUrl 随帧更新，重放取最新地址）
    const runner = runnerSocket('r1');
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_started',
      data: { width: 1280, height: 720, pageUrl: 'https://example.com/a', cliSession: 'ui2' },
    }));
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_frame',
      data: { seq: 1, ts: 1, jpeg: 'Zg==', width: 1280, height: 720, pageUrl: 'https://example.com/b', cliSession: 'ui2' },
    }));

    const userSocket = runnerSocket('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    registry.sendToConnection.mockClear();

    // 刷新页面后的 subscribe：重放 started（replay 标记 + 最新 pageUrl），chip / 画中画可恢复
    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(userSocket, expect.objectContaining({
      type: 'browser_live_started',
      sessionId: 11,
      data: expect.objectContaining({
        replay: true,
        width: 1280,
        height: 720,
        pageUrl: 'https://example.com/b',
        cliSession: 'ui2',
      }),
    }));

    // stopped 之后不再重放：已结束的直播不能被刷新复活成「直播中」；
    // 改下发 browser_live_absent 负向同步帧（重连校准：清除断线期间错过的 stopped 残留）
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_stopped', data: { reason: 'browser_exit' },
    }));
    registry.sendToConnection.mockClear();
    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledTimes(1);
    expect(registry.sendToConnection).toHaveBeenCalledWith(userSocket,
      expect.objectContaining({ type: 'browser_live_absent', sessionId: 11 }));
  });

  it('subscribe 负向同步：无直播态 / 终态残留 / CLI 连接的 absent 矩阵（重连校准）', async () => {
    // 从未有过直播：订阅也下发 absent（客户端对从未直播的会话按 no-op 处理）
    const fresh = buildHandler();
    fresh.registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const userSocket = runnerSocket('user-1');
    await fresh.handler.processTextMessage(userSocket, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    fresh.registry.sendToConnection.mockClear();
    await fresh.handler.processTextMessage(userSocket, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await flushMicrotasks();
    expect(fresh.registry.sendToConnection).toHaveBeenCalledWith(userSocket,
      expect.objectContaining({ type: 'browser_live_absent', sessionId: 11 }));

    // 终态会话且直播态仍在：租约方案（2026-12-14 §3.2/D6）后终态不关浏览器，
    // 缓存在 = 浏览器被故意留着，订阅照常重放「直播中」（不再按相位下发 absent）
    const terminal = buildHandler({ getSession: vi.fn(async () => session({ phase: 'COMPLETED' })) });
    terminal.registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const terminalRunner = runnerSocket('r9');
    await terminal.handler.processTextMessage(terminalRunner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    await terminal.handler.processTextMessage(terminalRunner, JSON.stringify({
      type: 'browser_live_started', data: { width: 800, height: 600, pageUrl: 'https://example.com/' },
    }));
    const terminalUser = runnerSocket('user-9');
    await terminal.handler.processTextMessage(terminalUser, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    terminal.registry.sendToConnection.mockClear();
    await terminal.handler.processTextMessage(terminalUser, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await flushMicrotasks();
    expect(terminal.registry.sendToConnection).toHaveBeenCalledTimes(1);
    expect(terminal.registry.sendToConnection).toHaveBeenCalledWith(terminalUser, expect.objectContaining({
      type: 'browser_live_started',
      sessionId: 11,
      data: expect.objectContaining({ replay: true, pageUrl: 'https://example.com/' }),
    }));

    // CLI 等无直播界面的连接：不重放也不发 absent（与重放同口径）
    const cli = buildHandler();
    cli.registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    cli.registry.getClientType.mockReturnValue('cli');
    const cliUser = runnerSocket('user-2');
    await cli.handler.processTextMessage(cliUser, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    cli.registry.sendToConnection.mockClear();
    await cli.handler.processTextMessage(cliUser, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await flushMicrotasks();
    expect(cli.registry.sendToConnection).not.toHaveBeenCalled();
  });

  it('frame 的空串 pageUrl / cliSession 也写入重放缓存', async () => {
    const { handler, registry } = buildHandler();
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));

    const runner = runnerSocket('r1');
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_started',
      data: { width: 800, height: 600, pageUrl: 'https://example.com/a', cliSession: 'ui2' },
    }));
    // 帧上报空串（如页面暂无 URL）：缓存要与 started 的落值口径一致，更新为最新空值，
    // 不能因为 falsy 判断继续沿用旧地址
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_frame',
      data: { seq: 1, ts: 1, jpeg: 'Zg==', width: 800, height: 600, pageUrl: '', cliSession: '' },
    }));

    const userSocket = runnerSocket('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    registry.sendToConnection.mockClear();

    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(userSocket, expect.objectContaining({
      type: 'browser_live_started',
      sessionId: 11,
      data: expect.objectContaining({ replay: true, pageUrl: '', cliSession: '' }),
    }));
  });

  it('notifyRunnerStopKeepsReplayStateUntilStoppedArrives', async () => {
    // 终态收尾只转发 stop：Browser.close 生效（stopped 回执）前浏览器仍在跑，
    // 并发的订阅 / 刷新仍应能重放直播态
    const { handler, registry } = buildHandler({ getSession: vi.fn(async () => session({ phase: 'RUNNING' })) });
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));

    const runner = runnerSocket('r1');
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_started',
      data: { width: 800, height: 600, pageUrl: 'https://example.com/', cliSession: 'ui2' },
    }));

    (handler as unknown as { notifyRunnerStop(sessionId: number): void }).notifyRunnerStop(11);

    const userSocket = runnerSocket('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    registry.sendToConnection.mockClear();

    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(userSocket, expect.objectContaining({
      type: 'browser_live_started',
      sessionId: 11,
      data: expect.objectContaining({ replay: true, pageUrl: 'https://example.com/' }),
    }));

    // stopped 回执到达后才清理，后续订阅不再重放——改下发 absent 负向同步帧（重连校准）
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_stopped', data: { reason: 'session_end' },
    }));
    registry.sendToConnection.mockClear();
    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledTimes(1);
    expect(registry.sendToConnection).toHaveBeenCalledWith(userSocket,
      expect.objectContaining({ type: 'browser_live_absent', sessionId: 11 }));
  });

  it('subscribeReplayStartedForTerminalSessionWhileStateLingers', async () => {
    // 租约方案（2026-12-14 §3.2/D6）：终态不再关浏览器，缓存在 = 浏览器被故意留着——
    // 终态会话订阅同样重放「直播中」，用户可以在直播里登录后再发「继续」接回页面
    let phase = 'RUNNING';
    const getSession = vi.fn(async () => session({ phase }));
    const { handler, registry } = buildHandler({ getSession });
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));

    const runner = runnerSocket('r1');
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_started', data: { width: 800, height: 600, pageUrl: 'https://example.com/' },
    }));

    phase = 'COMPLETED';

    const userSocket = runnerSocket('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    registry.sendToConnection.mockClear();

    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await flushMicrotasks();
    // 终态 + 缓存仍在：重放 started（replay: true），不按相位兜底下发 absent
    expect(registry.sendToConnection).toHaveBeenCalledTimes(1);
    expect(registry.sendToConnection).toHaveBeenCalledWith(userSocket, expect.objectContaining({
      type: 'browser_live_started',
      sessionId: 11,
      data: expect.objectContaining({ replay: true, pageUrl: 'https://example.com/' }),
    }));
  });

  it('subscribeReplayAbsSentForTerminalSessionWhenCacheCleared', async () => {
    // 浏览器真的关了（stopped 回执 / runner 断连清掉缓存）：终态会话订阅下发 absent
    // 负向同步，清客户端残留 isLive（绿点才能灰）
    let phase = 'COMPLETED';
    const getSession = vi.fn(async () => session({ phase }));
    const { handler, registry } = buildHandler({ getSession });
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));

    const userSocket = runnerSocket('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    registry.sendToConnection.mockClear();

    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledTimes(1);
    expect(registry.sendToConnection).toHaveBeenCalledWith(userSocket,
      expect.objectContaining({ type: 'browser_live_absent', sessionId: 11 }));
  });

  it('subscribeReplaySkipsClientTypesWithoutLiveView', async () => {
    const { handler, registry } = buildHandler();
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    registry.getClientType.mockReturnValue('cli');

    const runner = runnerSocket('r1');
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_started', data: { width: 800, height: 600, pageUrl: 'https://example.com/' },
    }));

    const userSocket = runnerSocket('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    registry.sendToConnection.mockClear();

    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await flushMicrotasks();
    // 终端 CLI 等无直播界面的连接不重放（避免无意义帧与未知事件）
    expect(registry.sendToConnection).not.toHaveBeenCalled();
  });
});

describe('StreamingWsHandler browser live 协作输入（方案 2026-11-27 §6）', () => {
  let jwt: JwtService;
  beforeEach(() => {
    jwt = new JwtService('runner-spec-secret', 3_600_000, 86_400_000, 7_200_000);
  });

  /** runner + 已鉴权用户连接就绪；返回两枚 socket。 */
  async function setup(handler: ReturnType<typeof buildHandler>['handler']) {
    const runner = runnerSocket('r1');
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    const userSocket = runnerSocket('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    return { runner, userSocket };
  }

  const validBatch = {
    targetId: 'T1',
    events: [
      { type: 'mousePressed', x: 10, y: 20, button: 'left' as const, clickCount: 1, modifiers: 2 },
      { type: 'mouseWheel', x: 10, y: 20, deltaX: 0, deltaY: -120 },
      { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 },
      { type: 'char', text: 'a' },
      { type: 'insertText', text: '你好' },
    ],
  };

  it('属主协作输入原样转发 runner（规整字段，不透传客户端多余字段）', async () => {
    const { handler, registry } = buildHandler();
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const { runner, userSocket } = await setup(handler);
    registry.sendToConnection.mockClear();

    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_input', sessionId: 11,
      data: { ...validBatch, extraField: 'should-not-relay' },
    }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(runner, {
      type: 'browser_live_input',
      data: { targetId: 'T1', events: validBatch.events },
    });
  });

  it('reload 导航事件通过校验并原样转发 runner（刷新当前页，无参数载荷）', async () => {
    const { handler, registry } = buildHandler();
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const { runner, userSocket } = await setup(handler);
    registry.sendToConnection.mockClear();

    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_input', sessionId: 11,
      data: { targetId: 'T1', events: [{ type: 'reload' }] },
    }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(runner, {
      type: 'browser_live_input',
      data: { targetId: 'T1', events: [{ type: 'reload' }] },
    });
  });

  it('非属主 / 不存在的会话：静默丢弃，不回错误帧、不转发', async () => {
    const foreign = buildHandler({ getSession: vi.fn(async () => session({ userId: 8 })) });
    foreign.registry.getUserId.mockReturnValue(7);
    const { userSocket } = await setup(foreign.handler);
    foreign.registry.sendToConnection.mockClear();
    foreign.registry.send.mockClear();

    await foreign.handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_input', sessionId: 11, data: validBatch,
    }));
    await flushMicrotasks();
    // 非属主：无转发、无 error 帧（D9：高频输入静默丢弃，不能每批回错刷屏）
    expect(foreign.registry.sendToConnection).not.toHaveBeenCalled();
    expect(foreign.registry.send).not.toHaveBeenCalled();

    const missing = buildHandler({ getSession: vi.fn(async () => null) });
    missing.registry.getUserId.mockReturnValue(7);
    const { userSocket: missingUser } = await setup(missing.handler);
    await missing.handler.processTextMessage(missingUser, JSON.stringify({
      type: 'browser_live_input', sessionId: 11, data: validBatch,
    }));
    await flushMicrotasks();
    expect(missing.registry.sendToConnection).not.toHaveBeenCalled();
    expect(missing.registry.send).not.toHaveBeenCalled();
  });

  it('属主校验 60s 缓存命中免查库（D9），非法批不触发任何查库/转发', async () => {
    const { handler, registry, getSession } = buildHandler();
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const { userSocket } = await setup(handler);

    for (let i = 0; i < 5; i++) {
      await handler.processTextMessage(userSocket, JSON.stringify({
        type: 'browser_live_input', sessionId: 11, data: { targetId: null, events: [{ type: 'mouseMoved', x: 1, y: 2 }] },
      }));
      await flushMicrotasks();
    }
    // 基线 1 次来自 runner_auth 握手：输入侧只查 1 次库，后续 4 批全部命中缓存
    expect(getSession).toHaveBeenCalledTimes(2, '缓存命中后不再查库');

    // 非法批：整批静默丢弃（坐标 NaN / 未知类型 / 空事件 / 超限）
    for (const bad of [
      { events: [{ type: 'mouseMoved', x: NaN, y: 1 }] },
      { events: [{ type: 'teleport', x: 1, y: 1 }] },
      { events: [] },
      { events: Array.from({ length: 33 }, () => ({ type: 'mouseMoved', x: 1, y: 1 })) },
      { targetId: 123, events: [{ type: 'char', text: 'a' }] },
      null,
    ]) {
      await handler.processTextMessage(userSocket, JSON.stringify({
        type: 'browser_live_input', sessionId: 11, data: bad,
      }));
      await flushMicrotasks();
    }
    expect(getSession).toHaveBeenCalledTimes(2, '非法批在属主校验前就被丢弃');
  });

  it('按会话事件数限速（60/s burst 180）：超限批静默丢弃、时间推进恢复', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
      const { userSocket } = await setup(handler);
      registry.sendToConnection.mockClear();

      const batch32 = { targetId: null, events: Array.from({ length: 32 }, (_, i) => ({ type: 'mouseMoved' as const, x: i, y: i })) };
      // burst 180：前 5 批（160 事件）转发；第 6 批需 32 令牌只剩 20 → 整批丢弃
      for (let i = 0; i < 5; i++) {
        await handler.processTextMessage(userSocket, JSON.stringify({ type: 'browser_live_input', sessionId: 11, data: batch32 }));
      }
      await handler.processTextMessage(userSocket, JSON.stringify({ type: 'browser_live_input', sessionId: 11, data: batch32 }));
      await flushMicrotasks();
      expect(registry.sendToConnection).toHaveBeenCalledTimes(5);

      // 时间推进 2s（补 120 令牌）恢复：限速高于客户端自限 50/s，合法速率不丢批（评审 P2-3）
      vi.setSystemTime(1_002_000);
      await handler.processTextMessage(userSocket, JSON.stringify({ type: 'browser_live_input', sessionId: 11, data: batch32 }));
      await flushMicrotasks();
      expect(registry.sendToConnection).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('无 runner 时输入被忽略（会话无浏览器直播）', async () => {
    const { handler, registry } = buildHandler();
    registry.getUserId.mockReturnValue(7);
    const userSocket = runnerSocket('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    registry.sendToConnection.mockClear();

    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_input', sessionId: 11, data: validBatch,
    }));
    await flushMicrotasks();
    expect(registry.sendToConnection).not.toHaveBeenCalled();
  });

  it('严格锁帧回归：输入到达不再放宽帧限速（D5 boost 已删除，恒基础 (6,12)）', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
      const { runner, userSocket } = await setup(handler);

      await handler.processTextMessage(userSocket, JSON.stringify({
        type: 'browser_live_input', sessionId: 11, data: validBatch,
      }));
      await flushMicrotasks();
      registry.sendToClientTypes.mockClear();

      // 输入后同毫秒连发 14 帧：仍按基础桶 (6,12)，只过 12 帧（boost 时代会过 14+）
      for (let i = 1; i <= 14; i++) {
        await handler.processTextMessage(runner, JSON.stringify({
          type: 'browser_frame', data: { seq: i, jpeg: 'x' },
        }));
      }
      expect(registry.sendToClientTypes).toHaveBeenCalledTimes(12);
    } finally {
      vi.useRealTimers();
    }
  });

  it('手动档帧限速：quality {quality,fps} 配置 per-session 桶 (fps+4, fps×2+4)；legacy {level} 回默认', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry } = buildHandler();
      registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
      const { runner, userSocket } = await setup(handler);
      registry.sendToConnection.mockClear();

      // fps=12 → (16, 28)：同毫秒连发 28 帧全过，第 29 帧丢弃
      await handler.processTextMessage(userSocket, JSON.stringify({
        type: 'browser_live_quality', sessionId: 11, data: { quality: 0, fps: 12 },
      }));
      await flushMicrotasks();
      expect(registry.sendToConnection).toHaveBeenCalledWith(runner, {
        type: 'browser_live_quality', data: { quality: 0, fps: 12 },
      });
      registry.sendToClientTypes.mockClear();
      for (let i = 1; i <= 29; i++) {
        await handler.processTextMessage(runner, JSON.stringify({
          type: 'browser_frame', data: { seq: i, jpeg: 'x' },
        }));
      }
      expect(registry.sendToClientTypes).toHaveBeenCalledTimes(28);

      // legacy {level} 到达：删自定义桶回默认 (6,12)——同毫秒 13 帧只过 12
      vi.advanceTimersByTime(60_000); // 补满令牌，排除余量干扰
      await handler.processTextMessage(userSocket, JSON.stringify({
        type: 'browser_live_quality', sessionId: 11, data: { level: 0 },
      }));
      await flushMicrotasks();
      registry.sendToClientTypes.mockClear();
      for (let i = 100; i <= 112; i++) {
        await handler.processTextMessage(runner, JSON.stringify({
          type: 'browser_frame', data: { seq: i, jpeg: 'x' },
        }));
      }
      expect(registry.sendToClientTypes).toHaveBeenCalledTimes(12);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runner 断开清理输入限速桶 / 手动档帧限速 / 属主缓存（方案 §6 清理口径）', async () => {
    const { handler, registry, getSession } = buildHandler();
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const { runner, userSocket } = await setup(handler);

    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_input', sessionId: 11, data: validBatch,
    }));
    await flushMicrotasks();
    // 基线 1 次来自 runner_auth：首次输入查库 1 次
    expect(getSession).toHaveBeenCalledTimes(2);

    handler.afterConnectionClosed(runner);

    // 缓存已清：下一次输入重新查库（runner 已断，转发为 no-op，但查库计数回升）
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_input', sessionId: 11, data: validBatch,
    }));
    await flushMicrotasks();
    expect(getSession).toHaveBeenCalledTimes(3);
  });

  it('属主缓存 60s TTL 过期后重新查库（D9）', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { handler, registry, getSession } = buildHandler();
      registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
      const { userSocket } = await setup(handler);

      await handler.processTextMessage(userSocket, JSON.stringify({
        type: 'browser_live_input', sessionId: 11, data: validBatch,
      }));
      await flushMicrotasks();
      expect(getSession).toHaveBeenCalledTimes(2); // runner_auth 1 + 首次输入 1

      // TTL 窗口内（+50s）：命中缓存不再查库
      vi.setSystemTime(1_050_000);
      await handler.processTextMessage(userSocket, JSON.stringify({
        type: 'browser_live_input', sessionId: 11, data: validBatch,
      }));
      await flushMicrotasks();
      expect(getSession).toHaveBeenCalledTimes(2);

      // 越过 60s（+61s）：缓存过期，重新查库
      vi.setSystemTime(1_061_000);
      await handler.processTextMessage(userSocket, JSON.stringify({
        type: 'browser_live_input', sessionId: 11, data: validBatch,
      }));
      await flushMicrotasks();
      expect(getSession).toHaveBeenCalledTimes(3);
      void registry;
    } finally {
      vi.useRealTimers();
    }
  });

  it('subscribe 重放的 started 携带 control 能力标记（刷新后协作入口恢复，评审 P2-1）', async () => {
    const { handler, registry } = buildHandler();
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));

    const runner = runnerSocket('r1');
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'browser_live_started',
      data: { width: 1280, height: 720, pageUrl: 'https://example.com/a', cliSession: 'ui2', control: true, manualQuality: true },
    }));

    const userSocket = runnerSocket('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'auth', token: jwt.generateToken(7, 'alice'),
    }));
    await flushMicrotasks();
    registry.sendToConnection.mockClear();

    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'subscribe', sessionId: 11 }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(userSocket, expect.objectContaining({
      type: 'browser_live_started',
      sessionId: 11,
      data: expect.objectContaining({ replay: true, control: true, manualQuality: true }),
    }));
  });

  it('协作画质反馈：属主校验后转发 runner；非法档位静默丢弃', async () => {
    const { handler, registry } = buildHandler();
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const { runner, userSocket } = await setup(handler);
    registry.sendToConnection.mockClear();

    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_quality', sessionId: 11, data: { level: 1 },
    }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(runner, {
      type: 'browser_live_quality', data: { level: 1 },
    });

    // 新形态 {quality,fps}：双旋钮手动档（manualQuality 能力端），data 原样转发
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_quality', sessionId: 11, data: { quality: 1, fps: 8 },
    }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(runner, {
      type: 'browser_live_quality', data: { quality: 1, fps: 8 },
    });

    // 超清（第 4 档）：新双旋钮与 legacy 单档均可转发
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_quality', sessionId: 11, data: { quality: 3, fps: 12 },
    }));
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_quality', sessionId: 11, data: { level: 3 },
    }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(runner, {
      type: 'browser_live_quality', data: { quality: 3, fps: 12 },
    });
    expect(registry.sendToConnection).toHaveBeenCalledWith(runner, {
      type: 'browser_live_quality', data: { level: 3 },
    });

    // 非法载荷（legacy 越界 / 新形态缺半边 / 越界 fps / 非 data）：静默丢弃，不转发
    for (const bad of [4, -1, 1.5, '1', null]) {
      await handler.processTextMessage(userSocket, JSON.stringify({
        type: 'browser_live_quality', sessionId: 11, data: { level: bad },
      }));
    }
    for (const bad of [
      { quality: 1 },
      { fps: 8 },
      { quality: 4, fps: 8 },
      { quality: 1, fps: 6 },
      { quality: 1, fps: '8' },
    ]) {
      await handler.processTextMessage(userSocket, JSON.stringify({
        type: 'browser_live_quality', sessionId: 11, data: bad,
      }));
    }
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_quality', sessionId: 11, data: null,
    }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledTimes(4);
  });

  it('协作画质反馈：按会话限速（1/s、burst 5）超限静默丢弃', async () => {
    const { handler, registry } = buildHandler();
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const { userSocket } = await setup(handler);
    registry.sendToConnection.mockClear();

    // 6 帧连发：burst 5 全过，第 6 帧被限速丢弃（1/s 补充在毫秒级循环内可忽略）
    for (let i = 0; i < 6; i++) {
      await handler.processTextMessage(userSocket, JSON.stringify({
        type: 'browser_live_quality', sessionId: 11, data: { level: i % 3 },
      }));
    }
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledTimes(5);
  });

  it('协作画质反馈：非属主静默丢弃（复用 D9 属主缓存，不重复查库）', async () => {
    const foreign = buildHandler({ getSession: vi.fn(async () => session({ userId: 8 })) });
    foreign.registry.getUserId.mockReturnValue(7);
    const { userSocket } = await setup(foreign.handler);
    foreign.registry.sendToConnection.mockClear();

    await foreign.handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_quality', sessionId: 11, data: { level: 2 },
    }));
    await flushMicrotasks();
    expect(foreign.registry.sendToConnection).not.toHaveBeenCalled();
    expect(foreign.registry.send).not.toHaveBeenCalled();
  });

  it('触摸事件校验矩阵（§16.2）：合法批转发，非法形状整批丢弃', async () => {
    const { handler, registry } = buildHandler();
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const { runner, userSocket } = await setup(handler);
    registry.sendToConnection.mockClear();

    const touchBatch = {
      targetId: 'T1',
      events: [
        { type: 'touchStart' as const, points: [{ x: 100, y: 200, id: 1 }] },
        { type: 'touchMove' as const, points: [{ x: 110, y: 210, id: 1 }, { x: 300, y: 300, id: 2 }] },
        { type: 'touchEnd' as const, points: [{ x: 300, y: 300, id: 2 }] },
        { type: 'touchEnd' as const, points: [] },
        { type: 'touchCancel' as const, points: [{ x: 300, y: 300, id: 2 }] },
        { type: 'touchCancel' as const, points: [] },
      ],
    };
    await handler.processTextMessage(userSocket, JSON.stringify({
      type: 'browser_live_input', sessionId: 11, data: touchBatch,
    }));
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(runner, {
      type: 'browser_live_input', data: touchBatch,
    });

    // 非法：touchStart 空点、id 越界 / 重复、>5 点、坐标越界（touchEnd 空数组合法）
    for (const bad of [
      { events: [{ type: 'touchStart', points: [] }] },
      { events: [{ type: 'touchStart', points: [{ x: 1, y: 1, id: 0 }] }] },
      { events: [{ type: 'touchStart', points: [{ x: 1, y: 1, id: 6 }] }] },
      { events: [{ type: 'touchMove', points: [{ x: 1, y: 1, id: 1 }, { x: 1, y: 1, id: 1 }] }] },
      { events: [{ type: 'touchStart', points: Array.from({ length: 6 }, (_, i) => ({ x: i, y: i, id: i + 1 })) }] },
      { events: [{ type: 'touchStart', points: [{ x: NaN, y: 1, id: 1 }] }] },
      { events: [{ type: 'touchMove', points: [{ x: 1, y: 1, id: 1 }], modifiers: 0x100 }] },
    ]) {
      await handler.processTextMessage(userSocket, JSON.stringify({
        type: 'browser_live_input', sessionId: 11, data: bad,
      }));
    }
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledTimes(1, '非法触摸批静默丢弃');
  });
});

// ---------- 审计 2026-11-28 修复回归 ----------

describe('StreamingWsHandler 协作输入保序与鉴权窗口（审计 2026-11-28）', () => {
  // 外层 describe 的 jwt 是 beforeEach 里的 let，作用域不达此处——自建同参实例
  const jwt = new JwtService('runner-spec-secret', 3_600_000, 86_400_000, 7_200_000);

  it('输入批按连接 FIFO：并发推进时批 2 查库不抢跑、转发保持到达序（问题 3，keyDown/keyUp 卡键）', async () => {
    // 查库用手动 deferred：runner_auth 一查 + 批 1 一查（批 2 按队排在批 1 后面，
    // 修复前它会并发开查、还可能先完成——keyUp 先于 keyDown 转发，远端按压卡死）
    const deferred: Array<(s: Session) => void> = [];
    const getSession = vi.fn(() => new Promise<Session>((resolve) => { deferred.push(resolve); }));
    const { handler, registry } = buildHandler({ getSession });
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const runner = runnerSocket('r1');

    const runnerAuthP = handler.processTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    deferred[0](session()); // runner_auth 查库完成（绑定 runner）
    await runnerAuthP;

    const userSocket = runnerSocket('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'auth', token: jwt.generateToken(7, 'alice') }));
    await flushMicrotasks();
    registry.sendToConnection.mockClear();

    const keyDown = JSON.stringify({ type: 'browser_live_input', sessionId: 11, data: { targetId: 'T1', events: [{ type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }] } });
    const keyUp = JSON.stringify({ type: 'browser_live_input', sessionId: 11, data: { targetId: 'T1', events: [{ type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }] } });
    // 两批都并发推进（与 attach 层 void 调用同构），互不 await
    void handler.processTextMessage(userSocket, keyDown);
    void handler.processTextMessage(userSocket, keyUp);
    await flushMicrotasks();

    // FIFO 生效的直接证据：批 2 在队里，查库未开始（修复前这里 deferred.length === 3）
    expect(deferred.length).toBe(2);

    deferred[1](session()); // 批 1 查库完成：转发 keyDown；批 2 开跑（属主缓存命中）
    await flushMicrotasks();

    const calls = registry.sendToConnection.mock.calls.filter((c) => (c[1] as { type?: string }).type === 'browser_live_input');
    expect(calls.length).toBe(2);
    const types = calls.map((c) => (c[1] as { data?: { events?: Array<{ type: string }> } }).data?.events?.[0]?.type);
    expect(types).toEqual(['keyDown', 'keyUp']);
  });

  it('runner_auth 异步校验窗口内到达的帧排队而非误杀（问题 36）', async () => {
    // handleTextMessage 全链路：runner_auth 未完成绑定时 browser_live_started 到达，
    // 修复前走「Not authenticated」closeConnection，修复后排队、绑定后按序处理
    let resolveSession: ((s: Session) => void) | null = null;
    const getSession = vi.fn(() => new Promise<Session>((resolve) => { resolveSession = resolve; }));
    const { handler, registry } = buildHandler({ getSession });
    const runner = runnerSocket('r1');

    const authTask = handler.handleTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    const startedTask = handler.handleTextMessage(runner, JSON.stringify({
      type: 'browser_live_started', sessionId: 11, data: { width: 800, height: 600, pageUrl: 'https://a.com', cliSession: 'default' },
    }));
    await flushMicrotasks();
    // 校验在途：帧已排队，连接未被误杀
    expect(registry.closeConnection).not.toHaveBeenCalledWith(runner, 'Not authenticated');
    resolveSession?.(session());
    await Promise.all([authTask, startedTask]);
    await flushMicrotasks();

    // started 帧被正常处理（广播给属主客户端），而不是被丢弃
    expect(registry.sendToClientTypes).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'browser_live_started', sessionId: 11 }), expect.anything());
    expect(registry.closeConnection).not.toHaveBeenCalledWith(runner, 'Not authenticated');
  });

  it('属主查库瞬态失败不写负缓存：下一批重试即恢复（问题 39，60s 黑洞）', async () => {
    // 调用序列：runner_auth（成功）→ 批 1 查库抛错（瞬态 DB 抖动）→ 批 2 查库成功
    let calls = 0;
    const getSession = vi.fn(async () => {
      calls += 1;
      if (calls === 2) throw new Error('db down');
      return session();
    });
    const { handler, registry } = buildHandler({ getSession });
    registry.getUserId.mockImplementation((s: { id: string }) => (s.id.startsWith('r') ? null : 7));
    const runner = runnerSocket('r1');
    await handler.processTextMessage(runner, JSON.stringify({
      type: 'runner_auth', token: jwt.generateShellToken(7, 'alice'), sessionId: 11,
    }));
    await flushMicrotasks();
    const userSocket = runnerSocket('user-1');
    await handler.processTextMessage(userSocket, JSON.stringify({ type: 'auth', token: jwt.generateToken(7, 'alice') }));
    await flushMicrotasks();
    registry.sendToConnection.mockClear();

    const batch = JSON.stringify({ type: 'browser_live_input', sessionId: 11, data: { targetId: 'T1', events: [{ type: 'mouseMoved', x: 1, y: 1 }] } });
    // 第一批：查库抛错被丢弃（不写缓存——修复前会把「非属主」钉进 60s TTL）
    await handler.processTextMessage(userSocket, batch);
    await flushMicrotasks();
    expect(registry.sendToConnection).not.toHaveBeenCalled();

    // 第二批：瞬态失败未被固化，查库成功后正常转发
    await handler.processTextMessage(userSocket, batch);
    await flushMicrotasks();
    expect(registry.sendToConnection).toHaveBeenCalledWith(runner, expect.objectContaining({ type: 'browser_live_input' }));
  });
});
