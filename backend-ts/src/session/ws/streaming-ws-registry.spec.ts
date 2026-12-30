import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamingWsRegistry, WS_OPEN, type WsSocket } from './streaming-ws-registry.js';
import { wsEvent } from './ws-event.js';

function mockSocket(id: string, sendImpl?: (data: string) => void): WsSocket {
  return {
    id,
    readyState: WS_OPEN,
    send: sendImpl ?? vi.fn(),
    close: vi.fn(),
  };
}

describe('StreamingWsRegistry', () => {
  let registry: StreamingWsRegistry;

  beforeEach(() => {
    registry = new StreamingWsRegistry(10);
  });

  afterEach(() => {
    registry.shutdown();
  });

  it('reportsNoDeliveryWithoutConnections', async () => {
    const result = await registry.sendWithResult(1, wsEvent('session_status', 10, { phase: 'COMPLETED' }));
    expect(result.successCount).toBe(0);
    expect(result.targetCount).toBe(0);
  });

  it('reportsSuccessWhenAnyOpenConnectionAcceptsMessage', async () => {
    const session = mockSocket('ws-1');
    registry.register(session, 1, 'electron');
    const result = await registry.sendWithResult(1, wsEvent('session_status', 10, { phase: 'COMPLETED' }));
    expect(result.successCount).toBe(1);
  });

  it('tracks the current session execution id until cleared', () => {
    expect(registry.getSessionExecution(10)).toBeUndefined();
    registry.setSessionExecution(10, 'exec-1');
    expect(registry.getSessionExecution(10)).toBe('exec-1');
    registry.setSessionExecution(10, 'exec-2');
    expect(registry.getSessionExecution(10)).toBe('exec-2');
    registry.clearSessionExecution(10);
    expect(registry.getSessionExecution(10)).toBeUndefined();
  });

  const wakeupTrigger = (runId: string) => ({
    type: 'subagent_result_wakeup' as const,
    runId,
    subagents: [{ executionId: 7, childSessionId: 91, name: '验收风险检查' }],
  });

  it('stores wakeup trigger and only clears it when executionId ownership matches', () => {
    const trigger = wakeupTrigger('r1');
    registry.setSessionWakeupTrigger(10, 'exec-1', trigger);
    expect(registry.getSessionWakeupTrigger(10)).toEqual({ executionId: 'exec-1', trigger });

    // 归属不匹配的 clear（陈旧 release/清理）不得删除当前 trigger。
    registry.clearSessionWakeupTrigger(10, 'exec-other');
    expect(registry.getSessionWakeupTrigger(10)?.executionId).toBe('exec-1');

    // 匹配归属才删除。
    registry.clearSessionWakeupTrigger(10, 'exec-1');
    expect(registry.getSessionWakeupTrigger(10)).toBeUndefined();
  });

  it('clears the previous wakeup trigger when a new execution id takes over', () => {
    registry.setSessionExecution(10, 'exec-1');
    registry.setSessionWakeupTrigger(10, 'exec-1', wakeupTrigger('r1'));

    // executionId 切换（新执行/重连到新 run）：setSessionExecution 清掉归属旧 id 的 trigger。
    registry.setSessionExecution(10, 'exec-2');
    expect(registry.getSessionWakeupTrigger(10)).toBeUndefined();

    // 新执行写入自己的 trigger，不被旧归属清理误删。
    const next = wakeupTrigger('r2');
    registry.setSessionWakeupTrigger(10, 'exec-2', next);
    expect(registry.getSessionWakeupTrigger(10)).toEqual({ executionId: 'exec-2', trigger: next });
  });

  it('clearSessionExecution removes the trigger owned by the current execution only', () => {
    registry.setSessionExecution(10, 'exec-2');
    registry.setSessionWakeupTrigger(10, 'exec-2', wakeupTrigger('r2'));

    registry.clearSessionExecution(10);
    expect(registry.getSessionExecution(10)).toBeUndefined();
    expect(registry.getSessionWakeupTrigger(10)).toBeUndefined();
  });

  it('clearSessionWakeupTrigger without an executionId removes the record unconditionally', () => {
    registry.setSessionWakeupTrigger(10, 'exec-1', wakeupTrigger('r1'));
    registry.clearSessionWakeupTrigger(10);
    expect(registry.getSessionWakeupTrigger(10)).toBeUndefined();
  });

  it('snapshots active tool calls until completion', () => {
    registry.trackActiveToolCall(10, 'exec-1', 'call-1', 'shell', '{"command":"npm test"}');
    registry.updateActiveToolCallArguments(10, 'call-1', '{"command":"npm run test"}');

    expect(registry.getActiveToolCalls(10)).toEqual([expect.objectContaining({
      tool_call_id: 'call-1',
      arguments: '{"command":"npm run test"}',
      executionId: 'exec-1',
    })]);

    registry.completeActiveToolCall(10, 'call-1');
    expect(registry.getActiveToolCalls(10)).toEqual([]);
  });

  it('records started_at on first sighting and keeps it across argument updates', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      registry.trackActiveToolCall(10, 'exec-1', 'call-1', 'shell', '{"command":"np');
      vi.setSystemTime(1_002_000);
      // 参数增量对同一 id 再次到达：起表时刻不重置——订阅重放据此算已耗时
      registry.trackActiveToolCall(10, 'exec-1', 'call-1', 'shell', '{"command":"npm test"}');

      expect(registry.getActiveToolCalls(10)).toEqual([expect.objectContaining({ started_at: 1_000_000 })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('updateDeviceName 刷新同设备全部在线连接的设备名（含非执行连接）', () => {
    const cli = mockSocket('ws-cli');
    const desktop = mockSocket('ws-desktop');
    registry.register(cli, 5, 'cli', undefined, true, { id: 'shared-device', name: 'MacBook-Pro.local', platform: 'darwin' });
    registry.register(desktop, 5, 'electron', undefined, true, { id: 'shared-device', name: 'MacBook-Pro.local', platform: 'darwin' });

    registry.updateDeviceName(5, 'shared-device', '书房 Mac');

    expect(registry.getDevice(5, 'shared-device')).toEqual({ id: 'shared-device', name: '书房 Mac', platform: 'darwin' });
    const names = registry.listConnections()
      .filter((conn) => conn.userId === 5 && conn.device?.id === 'shared-device')
      .map((conn) => conn.device?.name);
    expect(names).toEqual(['书房 Mac', '书房 Mac']);

    // 其他设备 / 其他用户不受影响
    registry.register(mockSocket('ws-other'), 6, 'cli', undefined, true, { id: 'shared-device', name: 'Other', platform: 'linux' });
    registry.updateDeviceName(5, 'shared-device', '新名');
    expect(registry.listConnections().find((conn) => conn.userId === 6)?.device?.name).toBe('Other');
  });

  it('sendToDeviceFamily reaches every connection sharing the device id', () => {
    // 回归（线上 session 2297）：桌面端与 mao-agent 共用 ~/.mao/agent-cli/device.json，
    // 同机两端是同一个 deviceId 但是两条独立 WS 连接。mao-agent 退出后它的连接可能
    // 仍在（半死空壳：活着但没有该会话上下文，收到请求也不回报）。只按 deviceExecutors
    // 里那一条投递就会空等到超时，因此同 deviceId 的存活连接全部纳入，桌面端可直接接手。
    const cliSend = vi.fn();
    const desktopSend = vi.fn();
    const cli = mockSocket('ws-cli', cliSend);
    const desktop = mockSocket('ws-desktop', desktopSend);
    registry.register(cli, 5, 'cli', undefined, true, { id: 'shared-device', name: 'Mac', platform: 'darwin' });
    registry.register(desktop, 5, 'electron', undefined, true, { id: 'shared-device', name: 'Mac', platform: 'darwin' });

    const result = registry.sendToDeviceFamily(5, 'shared-device', wsEvent('skill_sync_required', 10, { syncId: 's-1' }));

    expect(result.targetCount).toBe(2);
    expect(result.successCount).toBe(2);
    expect(cliSend).toHaveBeenCalled();
    expect(desktopSend).toHaveBeenCalled();
  });

  it('sendToDeviceFamily skips connections of another device and reports zero delivery when the device is offline', () => {
    // 另一台机器（Mac + Windows 各开一个桌面端）不会收到：否则它会在本地落一份用不了的
    // 技能副本，还可能抢先回报让服务端误判同步完成。
    const macSend = vi.fn();
    const otherSend = vi.fn();
    const mac = mockSocket('ws-mac', macSend);
    const other = mockSocket('ws-other', otherSend);
    registry.register(mac, 8, 'cli', undefined, true, { id: 'dev-mac', name: 'Mac', platform: 'darwin' });
    registry.register(other, 8, 'electron', undefined, true, { id: 'dev-other', name: 'Other', platform: 'linux' });

    const scoped = registry.sendToDeviceFamily(8, 'dev-mac', wsEvent('skill_sync_required', 10, {}));
    expect(scoped.targetCount).toBe(1);
    expect(macSend).toHaveBeenCalled();
    expect(otherSend).not.toHaveBeenCalled();

    // 设备整机离线：没有可投递连接，调用方据此快速失败而不等 60s 超时
    const offline = registry.sendToDeviceFamily(8, 'dev-absent', wsEvent('skill_sync_required', 10, {}));
    expect(offline.targetCount).toBe(0);
    expect(offline.successCount).toBe(0);

    // 浏览器 / 无设备身份的连接不参与设备族投递
    const browserSend = vi.fn();
    registry.register(mockSocket('ws-browser', browserSend), 8, 'browser');
    const browserOnly = registry.sendToDeviceFamily(8, 'dev-browser', wsEvent('skill_sync_required', 10, {}));
    expect(browserOnly.targetCount).toBe(0);
    expect(browserSend).not.toHaveBeenCalled();
  });

  it('sendToDeviceFamily reports zero delivery when the only connection is not writable', () => {
    const browserSend = vi.fn();
    const browser = mockSocket('ws-browser', browserSend);
    registry.register(browser, 6, 'browser');

    const empty = registry.sendToDeviceFamily(6, 'dev-1', wsEvent('skill_sync_required', 10, {}));
    expect(empty.targetCount).toBe(0);
    expect(empty.successCount).toBe(0);
    expect(browserSend).not.toHaveBeenCalled();

    // 写失败的连接计入 failureCount，供调用方区分「没目标」与「送了但没送达」
    const broken = mockSocket('ws-broken', () => { throw new Error('closed'); });
    registry.register(broken, 6, 'cli', undefined, true, { id: 'dev-broken', name: 'X', platform: 'linux' });
    const failed = registry.sendToDeviceFamily(6, 'dev-broken', wsEvent('skill_sync_required', 10, {}));
    expect(failed.targetCount).toBe(1);
    expect(failed.successCount).toBe(0);
    expect(failed.failureCount).toBe(1);
  });

  it('reportsFailureWhenAllWritesFail', async () => {
    const session = mockSocket('ws-2', () => { throw new Error('closed'); });
    registry.register(session, 1, 'electron');
    const result = await registry.sendWithResult(1, wsEvent('session_status', 10, { phase: 'FAILED' }));
    expect(result.failureCount).toBe(1);
    expect(result.successCount).toBe(0);
  });

  it('sendToLocalClients delivers synchronously and reports per-connection results', async () => {
    // 技能 / MCP 同步这类「必须有人响应」的帧走同步直发：调用方要用返回值判空立即失败，
    // 走异步增量队列会吞掉 send 异常成假成功，等待方空等到超时。
    const send = vi.fn();
    const broken = mockSocket('ws-broken', () => { throw new Error('closed'); });
    registry.register(mockSocket('ws-electron', send), 3, 'electron');
    registry.register(broken, 3, 'cli');

    const result = registry.sendToLocalClients(3, wsEvent('skill_sync_required', 10, { syncId: 's-1' }));
    expect(result.targetCount).toBe(2);
    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(1);
    expect(send).toHaveBeenCalled();

    // 浏览器连接不参与本地执行广播
    const browserSend = vi.fn();
    registry.register(mockSocket('ws-browser', browserSend), 3, 'browser');
    const scoped = registry.sendToLocalClients(3, wsEvent('skill_sync_required', 10, {}));
    expect(scoped.targetCount).toBe(2);
    expect(browserSend).not.toHaveBeenCalled();
  });

  it('treats cli as a distinct client type and a local executor', async () => {
    const send = vi.fn();
    const session = mockSocket('ws-cli', send);
    registry.register(session, 3, 'cli');
    expect(registry.hasLocalClientConnection(3)).toBe(true);
    registry.sendToLocalClients(3, wsEvent('tool_execute', 10, { requestId: 'r' }));
    expect(send).toHaveBeenCalled();
    const delivered = await registry.sendWithResult(3, wsEvent('session_status', 10, { phase: 'COMPLETED' }));
    expect(delivered.successCount).toBe(1);
  });

  it('does not treat browser as a local executor', async () => {
    const send = vi.fn();
    const session = mockSocket('ws-browser', send);
    registry.register(session, 4, 'browser');
    expect(registry.hasLocalClientConnection(4)).toBe(false);
    registry.sendToLocalClients(4, wsEvent('tool_execute', 10, { requestId: 'r' }));
    expect(send).not.toHaveBeenCalled();
  });

  it('delivers terminal frames even when the delta queue is saturated', async () => {
    const session = mockSocket('ws-full');
    registry.register(session, 9, 'electron');
    // 塞满普通队列（capacity=10）：此后增量帧应被丢弃
    for (let i = 0; i < 20; i++) {
      registry.send(9, wsEvent('content_delta', 10, { delta: `chunk-${i}` }));
    }
    const sent = (session.send as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => JSON.parse(String(c[0])).type);
    expect(sent).not.toContain('chunk-19');
    expect(registry.getOutboundQueueSize()).toBeLessThanOrEqual(10);

    // 终态帧仍须送达：客户端等待方靠它收敛执行态
    registry.send(9, wsEvent('session_status', 10, { phase: 'COMPLETED' }));
    const after = (session.send as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => JSON.parse(String(c[0])).type);
    expect(after).toContain('session_status');
    expect(after[after.length - 1]).toBe('session_status');

    const result = await registry.sendWithResult(9, wsEvent('message_end', 10, {}));
    expect(result.successCount).toBe(1);
  });

  it('resolves pending tracked events on shutdown instead of hanging', async () => {
    let resolved: unknown = null;
    const pending = registry.sendWithResult(1, wsEvent('session_status', 10, { phase: 'COMPLETED' })).then((r) => { resolved = r; });
    registry.shutdown();
    await pending;
    expect(resolved).toEqual({ targetCount: 0, successCount: 0, failureCount: 0 });
  });

  describe('页面操作能力声明（pageEnabled）', () => {
    it('缺省注册按开启：绑定 embed 会话后 isEmbedPageSession 为 true', () => {
      const socket = mockSocket('ws-1');
      registry.register(socket, 1, 'embed');
      registry.bindEmbedSession(10, socket);
      expect(registry.getPageEnabled(socket)).toBe(true);
      expect(registry.isEmbedPageSession(10)).toBe(true);
    });

    it('pageEnabled=false 注册：isEmbedPageSession 为 false，但 isEmbedSession 仍为 true', () => {
      const socket = mockSocket('ws-1');
      registry.register(socket, 1, 'embed', undefined, false);
      registry.bindEmbedSession(10, socket);
      expect(registry.getPageEnabled(socket)).toBe(false);
      // 连接仍是 embed 会话（用于事件投递），只是页面能力关闭
      expect(registry.isEmbedSession(10)).toBe(true);
      expect(registry.isEmbedPageSession(10)).toBe(false);
    });

    it('连接非 OPEN 时一律收敛为 false（即使声明过开启）', () => {
      const socket = mockSocket('ws-1');
      registry.register(socket, 1, 'embed');
      registry.bindEmbedSession(10, socket);
      socket.readyState = 2; // CLOSING
      expect(registry.isEmbedPageSession(10)).toBe(false);
    });

    it('未注册连接按开启缺省：getPageEnabled 返回 true', () => {
      expect(registry.getPageEnabled(mockSocket('ws-unknown'))).toBe(true);
    });

    it('unregister 后能力声明随连接清理，isEmbedPageSession 回落 false', () => {
      const socket = mockSocket('ws-1');
      registry.register(socket, 1, 'embed');
      registry.bindEmbedSession(10, socket);
      expect(registry.isEmbedPageSession(10)).toBe(true);
      registry.unregister(socket);
      expect(registry.isEmbedPageSession(10)).toBe(false);
      expect(registry.getPageEnabled(socket)).toBe(true);
    });

    it('重连重新声明：同一 socket 再次 register 覆盖上次的 pageEnabled', () => {
      const socket = mockSocket('ws-1');
      registry.register(socket, 1, 'embed', undefined, false);
      registry.bindEmbedSession(10, socket);
      expect(registry.isEmbedPageSession(10)).toBe(false);
      // 重连后宿主改为开启：auth 首帧重新声明
      registry.register(socket, 1, 'embed', undefined, true);
      expect(registry.getPageEnabled(socket)).toBe(true);
      expect(registry.isEmbedPageSession(10)).toBe(true);
    });
  });

  it('registersDeviceIdentityAndRoutesToTheLatestConnectionPerDevice', () => {
    const first = mockSocket('ws-1');
    const second = mockSocket('ws-2');
    registry.register(first, 7, 'electron', undefined, true, { id: 'dev-a', name: 'Mac A', platform: 'darwin' });
    expect(registry.getDeviceId(first)).toBe('dev-a');
    expect(registry.getDeviceInfo(first)).toEqual({ id: 'dev-a', name: 'Mac A', platform: 'darwin' });
    expect(registry.getDevice(7, 'dev-a')).toEqual({ id: 'dev-a', name: 'Mac A', platform: 'darwin' });
    expect(registry.hasDeviceConnection(7, 'dev-a')).toBe(true);
    expect(registry.getOnlineDeviceIds(7)).toEqual(['dev-a']);

    // 同 deviceId 覆盖为最新连接：只向新连接投递，避免同机多窗口重复执行
    registry.register(second, 7, 'electron', undefined, true, { id: 'dev-a', name: 'Mac A', platform: 'darwin' });
    const result = registry.sendToDevice(7, 'dev-a', wsEvent('tool_execute', 10, { requestId: 'r1' }));
    expect(result).toMatchObject({ targetCount: 1, successCount: 1 });
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).toHaveBeenCalled();

    // 旧连接断开不清掉新连接；新连接断开后设备才离线
    registry.unregister(first);
    expect(registry.hasDeviceConnection(7, 'dev-a')).toBe(true);
    registry.unregister(second);
    expect(registry.hasDeviceConnection(7, 'dev-a')).toBe(false);
    expect(registry.getOnlineDeviceIds(7)).toEqual([]);
  });

  it('doesNotRegisterDeviceForNonLocalClientsAndReturnsEmptyDelivery', () => {
    const browser = mockSocket('ws-browser');
    registry.register(browser, 7, 'browser', undefined, true, { id: 'dev-fake', name: 'x', platform: 'linux' });
    expect(registry.getDeviceId(browser)).toBeNull();
    expect(registry.hasDeviceConnection(7, 'dev-fake')).toBe(false);
    const missing = registry.sendToDevice(7, 'dev-none', wsEvent('tool_execute', 10, {}));
    expect(missing).toEqual({ targetCount: 0, successCount: 0, failureCount: 0 });
  });

  it('replacesDeviceMappingWhenSameSocketReauthsWithNewDevice', () => {
    const socket = mockSocket('ws-1');
    registry.register(socket, 7, 'electron', undefined, true, { id: 'dev-a', name: 'A', platform: 'darwin' });
    registry.register(socket, 7, 'electron', undefined, true, { id: 'dev-b', name: 'B', platform: 'darwin' });
    expect(registry.getDeviceId(socket)).toBe('dev-b');
    expect(registry.hasDeviceConnection(7, 'dev-a')).toBe(false);
    expect(registry.hasDeviceConnection(7, 'dev-b')).toBe(true);
  });

  // 同机多窗口 / 多个 CLI 进程共用同一 deviceId（技术方案 2026-11-05 D4）：
  // 执行连接断开必须回落另一条存活连接，否则设备被整体误判离线（定向投递 / 在线态 / failAllForDevice 全失真）。
  it('fallsBackToRemainingConnectionWhenExecutorDisconnects', () => {
    const first = mockSocket('ws-1');
    const second = mockSocket('ws-2');
    registry.register(first, 7, 'cli', undefined, true, { id: 'dev-a', name: 'Host', platform: 'linux' });
    registry.register(second, 7, 'cli', undefined, true, { id: 'dev-a', name: 'Host', platform: 'linux' });
    expect(registry.getDeviceExecutorSocket(7, 'dev-a')).toBe(second);

    registry.unregister(second);
    expect(registry.hasDeviceConnection(7, 'dev-a')).toBe(true);
    expect(registry.getDeviceExecutorSocket(7, 'dev-a')).toBe(first);
    expect(registry.getOnlineDeviceIds(7)).toEqual(['dev-a']);
    const result = registry.sendToDevice(7, 'dev-a', wsEvent('tool_execute', 10, { requestId: 'r1' }));
    expect(result).toMatchObject({ targetCount: 1, successCount: 1 });
    expect(first.send).toHaveBeenCalled();

    // 设备最后一条连接也断开后才算离线
    registry.unregister(first);
    expect(registry.hasDeviceConnection(7, 'dev-a')).toBe(false);
    expect(registry.getOnlineDeviceIds(7)).toEqual([]);
  });

  it('keepsNewerExecutorWhenStaleSameDeviceConnectionCloses', () => {
    const first = mockSocket('ws-1');
    const second = mockSocket('ws-2');
    registry.register(first, 7, 'electron', undefined, true, { id: 'dev-a', name: 'Mac', platform: 'darwin' });
    registry.register(second, 7, 'electron', undefined, true, { id: 'dev-a', name: 'Mac', platform: 'darwin' });
    // 旧连接（非执行连接）断开：不得回落到它，执行连接仍是 second
    registry.unregister(first);
    expect(registry.hasDeviceConnection(7, 'dev-a')).toBe(true);
    registry.sendToDevice(7, 'dev-a', wsEvent('tool_execute', 10, {}));
    expect(second.send).toHaveBeenCalled();
  });

  // 线上事故回归（2026-11-10 会话 2316）：执行连接还在 deviceExecutors 里但已不可写
  // （半死空壳），tool_execute 只按这一条投就会进黑洞。此时须回落到同 deviceId 的
  // 另一条存活连接（桌面端），让请求真正有人接手；零投递则由调用方立即判通道失效。
  it('sendToDevice falls back to another live connection of the same device', () => {
    const dead = mockSocket('ws-dead');
    dead.readyState = 3; // CLOSED：仍在 deviceExecutors，但已不可写
    const live = mockSocket('ws-live');
    registry.register(dead, 7, 'cli', undefined, true, { id: 'dev-a', name: 'Host', platform: 'linux' });
    registry.register(live, 7, 'cli', undefined, true, { id: 'dev-a', name: 'Host', platform: 'linux' });
    // 后注册的 live 成为执行连接，dead 作为同设备另一条连接留存
    registry.releaseDevice(7, 'dev-a', live);

    const result = registry.sendToDevice(7, 'dev-a', wsEvent('tool_execute', 10, { requestId: 'r1' }));
    expect(result).toMatchObject({ targetCount: 1, successCount: 1 });
    expect(dead.send).not.toHaveBeenCalled();
    expect(live.send).toHaveBeenCalled();
  });

  it('sendToDevice reports zero delivery when no same-device connection is writable', () => {
    const dead = mockSocket('ws-dead');
    dead.readyState = 3;
    registry.register(dead, 7, 'cli', undefined, true, { id: 'dev-a', name: 'Host', platform: 'linux' });
    registry.releaseDevice(7, 'dev-a', dead);
    const result = registry.sendToDevice(7, 'dev-a', wsEvent('tool_execute', 10, { requestId: 'r1' }));
    expect(result).toEqual({ targetCount: 0, successCount: 0, failureCount: 0 });
    expect(dead.send).not.toHaveBeenCalled();
  });
});

describe('StreamingWsRegistry listConnections（管理后台在线设备页）', () => {
  let registry: StreamingWsRegistry;

  beforeEach(() => {
    registry = new StreamingWsRegistry(10);
  });

  afterEach(() => {
    registry.shutdown();
  });

  it('returnsFullSnapshotFieldsForLocalClientWithDevice', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_760_000_000_000);
      registry.register(
        mockSocket('ws-1'),
        7,
        'electron',
        { userId: 7, authSource: 'company_sso', expiresAt: 1_760_100_000_000 },
        true,
        { id: 'dev-a', name: 'Mac', platform: 'darwin' },
      );

      expect(registry.listConnections()).toEqual([{
        wsSessionId: 'ws-1',
        userId: 7,
        clientType: 'electron',
        connectedAt: 1_760_000_000_000,
        authExpiresAt: 1_760_100_000_000,
        authSource: 'company_sso',
        clientVersion: null,
        device: { id: 'dev-a', name: 'Mac', platform: 'darwin' },
      }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('storesClientVersionAndClearsItOnReRegisterWithoutOne', () => {
    const session = mockSocket('ws-1');
    registry.register(session, 7, 'electron', undefined, true, { id: 'dev-a', name: 'Mac', platform: 'darwin' }, undefined, '0.0.532');
    expect(registry.listConnections()[0].clientVersion).toBe('0.0.532');
    registry.register(session, 7, 'electron', undefined, true, { id: 'dev-a', name: 'Mac', platform: 'darwin' });
    expect(registry.listConnections()[0].clientVersion).toBeNull();
  });

  it('browserConnectionKeepsJwtExpiryWithoutAuthSource', () => {
    registry.register(mockSocket('ws-1'), 3, 'browser', { userId: 3, expiresAt: 1_760_100_000_000 });
    const snap = registry.listConnections();
    expect(snap).toHaveLength(1);
    expect(snap[0]).toMatchObject({ clientType: 'browser', authExpiresAt: 1_760_100_000_000, authSource: null, device: null });
  });

  it('unregisterRemovesConnectionFromSnapshot', () => {
    const session = mockSocket('ws-1');
    registry.register(session, 1, 'cli', undefined, true, { id: 'dev-a', name: 'Host', platform: 'linux' });
    expect(registry.listConnections()).toHaveLength(1);
    registry.unregister(session);
    expect(registry.listConnections()).toEqual([]);
  });

  it('reRegisterRefreshesConnectedAtForSameSocket', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const session = mockSocket('ws-1');
      registry.register(session, 1, 'electron');
      expect(registry.listConnections()[0].connectedAt).toBe(1_000_000);
      // 同 socket 重新 auth（token 换发后重注册）：connectedAt 以最后一次为准
      vi.setSystemTime(1_500_000);
      registry.register(session, 1, 'electron', { userId: 1, expiresAt: 9_999_999 });
      expect(registry.listConnections()[0]).toMatchObject({ connectedAt: 1_500_000, authExpiresAt: 9_999_999 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('sameDeviceMultiWindowConnectionsAllAppear', () => {
    // 列表页要看到同设备的多条连接（多窗口/多进程），去重口径交给聚合层
    registry.register(mockSocket('ws-1'), 5, 'electron', undefined, true, { id: 'dev-a', name: 'Mac', platform: 'darwin' });
    registry.register(mockSocket('ws-2'), 5, 'electron', undefined, true, { id: 'dev-a', name: 'Mac', platform: 'darwin' });
    registry.register(mockSocket('ws-3'), 5, 'cli', undefined, true, { id: 'dev-a', name: 'Mac', platform: 'darwin' });
    const snaps = registry.listConnections();
    expect(snaps).toHaveLength(3);
    expect(new Set(snaps.map((s) => s.wsSessionId))).toEqual(new Set(['ws-1', 'ws-2', 'ws-3']));
    expect(snaps.every((s) => s.device?.id === 'dev-a')).toBe(true);
  });

  it('browserAndroidEmbedConnectionsReportNoDevice', () => {
    registry.register(mockSocket('ws-1'), 1, 'browser');
    registry.register(mockSocket('ws-2'), 1, 'android');
    registry.register(mockSocket('ws-3'), 1, 'embed');
    const snaps = registry.listConnections();
    expect(snaps.map((s) => s.clientType)).toEqual(['browser', 'android', 'embed']);
    expect(snaps.every((s) => s.device === null)).toBe(true);
  });

  it('expiredSsoConnectionStillAppearsWithoutBeingClosed', () => {
    // 读路径纯只读：过期连接由既有惰性关闭机制（下一帧收发）兜底，快照不触发 close
    const socket = mockSocket('ws-1');
    registry.register(socket, 2, 'browser', { userId: 2, authSource: 'company_sso', expiresAt: 1 });
    const snaps = registry.listConnections();
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({ authExpiresAt: 1, authSource: 'company_sso' });
    expect(socket.close).not.toHaveBeenCalled();
  });
});

describe('sendToFileCapableDevice（文件代理分层投递，技术方案 2026-11-17 D11 / 2026-11-18）', () => {
  let registry: StreamingWsRegistry;

  const DEVICE = { id: 'dev-1', name: 'Mac', platform: 'darwin' };
  const FILE_OP = new Set(['file_op']);
  const FILE_OP_WRITE = new Set(['file_op', 'file_op_write']);
  const OTHER = new Set(['other_tool']);

  function reg(id: string, clientType: string, capabilities?: ReadonlySet<string>, userId = 7, sendImpl?: (data: string) => void): WsSocket {
    const socket = mockSocket(id, sendImpl);
    registry.register(socket, userId, clientType, undefined, true, DEVICE, capabilities);
    return socket;
  }

  beforeEach(() => {
    registry = new StreamingWsRegistry(10);
  });

  afterEach(() => {
    registry.shutdown();
  });

  it('deliversToElectronConnectionOfTheBoundDevice（显式声明档 1）', () => {
    const socket = reg('ws-1', 'electron', FILE_OP);
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }));
    expect(result.status).toBe('delivered');
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(socket.send.mock.calls[0][0] as string).type).toBe('file_op_request');
  });

  it('deliversToCliConnectionThatDeclaresFileOp（档 2：CLI 显式声明可投递）', () => {
    const cliSocket = reg('ws-cli', 'cli', FILE_OP);
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }));
    expect(result.status).toBe('delivered');
    expect((result as { socket: WsSocket }).socket.id).toBe('ws-cli');
    expect(cliSocket.send).toHaveBeenCalledTimes(1);
  });

  it('prefersDeclaredElectronOverDeclaredCli（档 1 先于档 2：声明端内部 electron 优先）', () => {
    const electronSocket = reg('ws-electron', 'electron', FILE_OP);
    const cliSocket = reg('ws-cli', 'cli', FILE_OP);
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }));
    expect(result.status).toBe('delivered');
    expect((result as { socket: WsSocket }).socket.id).toBe('ws-electron');
    expect(cliSocket.send).not.toHaveBeenCalled();
  });

  it('deliversToLegacyElectronWithoutCapabilities（档 3：11-17~now 桌面端 legacy 回退）', () => {
    const socket = reg('ws-legacy', 'electron');
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }));
    expect(result.status).toBe('delivered');
    expect((result as { socket: WsSocket }).socket.id).toBe('ws-legacy');
  });

  it('prefersDeclaredCliOverLegacyElectron（档序核心：同机旧桌面 + 新 CLI 投 CLI 不投旧桌面）', () => {
    // 旧桌面（<11-17，无 handler 且未声明）若先命中会白等 15s 超时；显式声明的 cli 必须先于 legacy electron
    const legacyElectron = reg('ws-old-desktop', 'electron');
    const newCli = reg('ws-new-cli', 'cli', FILE_OP);
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }));
    expect(result.status).toBe('delivered');
    expect((result as { socket: WsSocket }).socket.id).toBe('ws-new-cli');
    expect(legacyElectron.send).not.toHaveBeenCalled();
    // 11-17 桌面（legacy 但有 handler）+ 新 CLI 并存：同样改投 CLI（两端 DTO 与归一化同形，UI 无感）
    registry.shutdown();
    registry = new StreamingWsRegistry(10);
    reg('ws-desktop-1117', 'electron');
    const cli2 = reg('ws-cli-1118', 'cli', FILE_OP);
    const again = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r2' }));
    expect(again.status).toBe('delivered');
    expect((again as { socket: WsSocket }).socket.id).toBe('ws-cli-1118');
    expect(cli2.send).toHaveBeenCalledTimes(1);
  });

  it('reportsCliOnlyWhenDeviceOnlyHasLegacyCli（档 4：旧版 CLI 升级提示）', () => {
    const cliSocket = reg('ws-cli', 'cli');
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }));
    expect(result.status).toBe('cliOnly');
    expect(cliSocket.send).not.toHaveBeenCalled();
  });

  it('reportsNoCapableWhenAllConnectionsDeclareWithoutFileOp（档 5：版本过旧提示）', () => {
    reg('ws-electron', 'electron', OTHER);
    reg('ws-cli', 'cli', OTHER);
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }));
    expect(result.status).toBe('noCapable');
  });

  it('file_op_write：只投声明写能力的连接，electron 优先、无 legacy 回退（2026-12-28 D3）', () => {
    // 只声明 file_op（旧版 11-17/11-18 客户端）→ 不投递，回 noCapable
    const oldElectron = reg('ws-old-electron', 'electron', FILE_OP);
    const oldCli = reg('ws-old-cli', 'cli', FILE_OP);
    expect(registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, {}), 'file_op_write').status).toBe('noCapable');
    expect(oldElectron.send).not.toHaveBeenCalled();
    expect(oldCli.send).not.toHaveBeenCalled();

    // 新桌面 + 新 CLI 并存：electron 优先
    registry.shutdown();
    registry = new StreamingWsRegistry(10);
    const newElectron = reg('ws-electron', 'electron', FILE_OP_WRITE);
    const newCli = reg('ws-cli', 'cli', FILE_OP_WRITE);
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, {}), 'file_op_write');
    expect(result.status).toBe('delivered');
    expect((result as { socket: WsSocket }).socket.id).toBe('ws-electron');
    expect(newElectron.send).toHaveBeenCalledTimes(1);
    expect(newCli.send).not.toHaveBeenCalled();

    // 只有声明写能力的 CLI：投 CLI
    registry.shutdown();
    registry = new StreamingWsRegistry(10);
    const onlyCli = reg('ws-cli-only', 'cli', FILE_OP_WRITE);
    const cliResult = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, {}), 'file_op_write');
    expect(cliResult.status).toBe('delivered');
    expect((cliResult as { socket: WsSocket }).socket.id).toBe('ws-cli-only');
    expect(onlyCli.send).toHaveBeenCalledTimes(1);
  });

  it('file_op_write：旧版未声明 CLI → cliOnly；legacy 桌面不参与写投递；无连接 → offline', () => {
    const legacyDesktop = reg('ws-legacy-electron', 'electron');
    const legacyCli = reg('ws-legacy-cli', 'cli');
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, {}), 'file_op_write');
    expect(result.status).toBe('cliOnly');
    expect(legacyDesktop.send).not.toHaveBeenCalled();
    expect(legacyCli.send).not.toHaveBeenCalled();

    // 仅 legacy 桌面（无 CLI）→ noCapable，不投 legacy 桌面
    registry.shutdown();
    registry = new StreamingWsRegistry(10);
    const onlyLegacyDesktop = reg('ws-legacy-electron', 'electron');
    expect(registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, {}), 'file_op_write').status).toBe('noCapable');
    expect(onlyLegacyDesktop.send).not.toHaveBeenCalled();
    expect(registry.sendToFileCapableDevice(7, 'dev-none', wsEvent('file_op_request', 11, {}), 'file_op_write').status).toBe('offline');
  });

  it('attachment_upload：仅投显式声明附件能力的连接，旧 file_op_write 端不投递（无 legacy 回退）', () => {
    const oldElectron = reg('ws-old-electron', 'electron', FILE_OP_WRITE);
    const oldCli = reg('ws-old-cli', 'cli', FILE_OP_WRITE);
    expect(registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, {}), 'attachment_upload').status).toBe('noCapable');
    expect(oldElectron.send).not.toHaveBeenCalled();
    expect(oldCli.send).not.toHaveBeenCalled();

    registry.shutdown();
    registry = new StreamingWsRegistry(10);
    const legacyDesktop = reg('ws-legacy-electron', 'electron');
    expect(registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, {}), 'attachment_upload').status).toBe('noCapable');
    expect(legacyDesktop.send).not.toHaveBeenCalled();

    registry.shutdown();
    registry = new StreamingWsRegistry(10);
    const FILE_OP_ATTACHMENT = new Set(['file_op', 'attachment_upload']);
    const newElectron = reg('ws-electron', 'electron', FILE_OP_ATTACHMENT);
    const newCli = reg('ws-cli', 'cli', FILE_OP_ATTACHMENT);
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, {}), 'attachment_upload');
    expect(result.status).toBe('delivered');
    expect((result as { socket: WsSocket }).socket.id).toBe('ws-electron');
    expect(newElectron.send).toHaveBeenCalledTimes(1);
    expect(newCli.send).not.toHaveBeenCalled();
  });

  it('reportsOfflineWhenDeviceHasNoAliveConnection', () => {
    expect(registry.sendToFileCapableDevice(7, 'dev-none', wsEvent('file_op_request', 11, {})).status).toBe('offline');
    // 设备连接存在但另一设备：不投递
    registry.register(mockSocket('ws-1'), 7, 'electron', undefined, true, { id: 'dev-other', name: 'Win', platform: 'win32' });
    expect(registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, {})).status).toBe('offline');
  });

  it('doesNotDeliverToConnectionsOfAnotherUserOrBrowserClient', () => {
    // browser 连接即使碰巧带 device 字段也不进设备索引（register 白名单），不会收到投递
    registry.register(mockSocket('ws-b'), 7, 'browser');
    registry.register(mockSocket('ws-other-user'), 8, 'electron', undefined, true, { id: 'dev-1', name: 'Mac', platform: 'darwin' });
    expect(registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, {})).status).toBe('offline');
  });

  it('reportsOfflineWhenSendThrows', () => {
    reg('ws-1', 'electron', FILE_OP, 7, () => { throw new Error('broken pipe'); });
    expect(registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, {})).status).toBe('offline');
  });

  it('clearsCapabilitiesOnUnregisterAndOverwrite', () => {
    const socket = reg('ws-1', 'cli', FILE_OP);
    expect(registry.hasCapability(socket, 'file_op')).toBe(true);
    // 同 socket 重复注册不带能力：先清后写
    registry.register(socket, 7, 'cli', undefined, true, DEVICE);
    expect(registry.hasCapability(socket, 'file_op')).toBe(false);
    registry.register(socket, 7, 'cli', undefined, true, DEVICE, FILE_OP);
    registry.unregister(socket);
    expect(registry.hasCapability(socket, 'file_op')).toBe(false);
  });

  it('storesConnectionApprovalPolicyPerSocketAndClearsIt', () => {
    const socket = mockSocket('ws-yolo');
    const plain = mockSocket('ws-plain');
    registry.register(socket, 7, 'cli', undefined, true, DEVICE, undefined, null, false, 'yolo');
    expect(registry.getConnectionApprovalPolicy(socket)).toBe('yolo');
    expect(registry.isConnectionAutoApprove(socket)).toBe(true);
    // 缺省不带 / 同 socket 重复注册不带：清掉旧策略，不跨重连粘滞
    registry.register(plain, 7, 'cli', undefined, true, DEVICE);
    expect(registry.getConnectionApprovalPolicy(plain)).toBeNull();
    expect(registry.isConnectionAutoApprove(plain)).toBe(false);
    registry.register(socket, 7, 'cli', undefined, true, DEVICE);
    expect(registry.isConnectionAutoApprove(socket)).toBe(false);
    registry.register(socket, 7, 'cli', undefined, true, DEVICE, undefined, null, false, 'yolo');
    registry.unregister(socket);
    expect(registry.getConnectionApprovalPolicy(socket)).toBeNull();
    expect(registry.isConnectionAutoApprove(socket)).toBe(false);
    expect(registry.getConnectionApprovalPolicy(null)).toBeNull();
    expect(registry.isConnectionAutoApprove(undefined)).toBe(false);
  });
});

describe('StreamingWsRegistry.sendToClientTypes', () => {
  it('deliversOnlyToDeclaredClientTypes', () => {
    const registry = new StreamingWsRegistry(10);
    try {
      const sends: Record<string, ReturnType<typeof vi.fn>> = {};
      const register = (id: string, clientType: string) => {
        const send = vi.fn();
        sends[id] = send;
        registry.register(mockSocket(id, send), 1, clientType);
      };
      register('ws-electron', 'electron');
      register('ws-browser', 'browser');
      register('ws-android', 'android');
      register('ws-cli', 'cli');

      registry.sendToClientTypes(1, wsEvent('browser_frame', 11, { seq: 1 }), new Set(['electron', 'browser']));

      expect(sends['ws-electron']).toHaveBeenCalledTimes(1);
      expect(sends['ws-browser']).toHaveBeenCalledTimes(1);
      // 安卓不收直播帧（带宽保护）；cli 也不在声明集合内
      expect(sends['ws-android']).not.toHaveBeenCalled();
      expect(sends['ws-cli']).not.toHaveBeenCalled();
    } finally {
      registry.shutdown();
    }
  });

  it('普通队列满时保留调度终态', () => {
    const registry = new StreamingWsRegistry(0);
    try {
      const send = vi.fn();
      registry.register(mockSocket('ws-1', send), 1, 'electron');
      registry.send(1, wsEvent('session_dispatch_updated', 11, { mainState: 'IDLE' }));
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('session_dispatch_updated'));
    } finally { registry.shutdown(); }
  });

  it('classifiesBrowserLiveWindowEventsAsCritical', () => {
    // started/stopped 走关键队列（低频、丢失会卡窗态）；browser_frame 走普通队列可丢。
    // 关键性不直接暴露：用容量 0 的普通队列验证——关键帧仍可达，普通帧被丢。
    const registry = new StreamingWsRegistry(0);
    try {
      const send = vi.fn();
      registry.register(mockSocket('ws-1', send), 1, 'electron');
      registry.send(1, wsEvent('browser_frame', 11, { seq: 1, jpeg: 'x' }));
      registry.send(1, wsEvent('browser_live_started', 11, { width: 1280, height: 720 }));
      registry.send(1, wsEvent('browser_live_stopped', 11, { reason: 'browser_exit' }));
      expect(send).toHaveBeenCalledTimes(2);
      const types = [0, 1].map((i) => (send.mock.calls[i][0] as string).includes('"browser_live_'));
      expect(types.every(Boolean)).toBe(true);
    } finally {
      registry.shutdown();
    }
  });

});

describe('sendToFileCapableDevice git_op（技术方案 2026-12-30）', () => {
  let registry: StreamingWsRegistry;
  const DEVICE = { id: 'dev-1', name: 'Mac', platform: 'darwin' };
  const FILE_OP_WRITE = new Set(['file_op', 'file_op_write']);
  const GIT_OP = new Set(['file_op', 'file_op_write', 'git_op']);

  function reg(id: string, clientType: string, capabilities?: ReadonlySet<string>, userId = 7): WsSocket {
    const socket = mockSocket(id);
    registry.register(socket, userId, clientType, undefined, true, DEVICE, capabilities);
    return socket;
  }

  beforeEach(() => {
    registry = new StreamingWsRegistry(10);
  });

  afterEach(() => {
    registry.shutdown();
  });

  it('git_op 投递：仅声明 git_op 的 electron 命中（无 legacy 回退）', () => {
    const socket = reg('ws-1', 'electron', GIT_OP);
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }), 'git_op');
    expect(result.status).toBe('delivered');
    expect(socket.send).toHaveBeenCalledTimes(1);
  });

  it('git_op 无命中：未声明 git_op 的 electron（旧壳）→ noCapable，不投递', () => {
    const socket = reg('ws-legacy', 'electron', FILE_OP_WRITE);
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }), 'git_op');
    expect(result.status).toBe('noCapable');
    expect(socket.send).not.toHaveBeenCalled();
  });

  it('git_op 无命中：无 electron 连接、仅有现行 CLI（已声明 file_op）→ cliOnly', () => {
    const cli = reg('ws-cli', 'cli', FILE_OP_WRITE);
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }), 'git_op');
    expect(result.status).toBe('cliOnly');
    expect(cli.send).not.toHaveBeenCalled();
  });

  it('git_op 无命中：无 electron 连接、仅有旧 CLI（未声明能力）→ cliOnly', () => {
    reg('ws-cli-old', 'cli');
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }), 'git_op');
    expect(result.status).toBe('cliOnly');
  });

  it('git_op 无命中：旧壳 electron + CLI 并存 → noCapable（优先提示桌面升级）', () => {
    reg('ws-electron-legacy', 'electron', FILE_OP_WRITE);
    reg('ws-cli', 'cli', FILE_OP_WRITE);
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }), 'git_op');
    expect(result.status).toBe('noCapable');
  });

  it('git_op 投递：仅 CLI 声明 git_op → delivered 给 CLI（2026-12-30 CLI 执行端方案）', () => {
    const cli = reg('ws-cli-git', 'cli', new Set(['file_op', 'file_op_write', 'attachment_upload', 'git_op']));
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }), 'git_op');
    expect(result.status).toBe('delivered');
    expect(cli.send).toHaveBeenCalledTimes(1);
  });

  it('git_op 投递：旧 electron（无 git_op）+ 新 CLI（有 git_op）→ delivered 给 CLI', () => {
    const electron = reg('ws-electron-legacy', 'electron', FILE_OP_WRITE);
    const cli = reg('ws-cli-git', 'cli', GIT_OP);
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }), 'git_op');
    expect(result.status).toBe('delivered');
    if (result.status === 'delivered') expect(result.socket).toBe(cli);
    expect(electron.send).not.toHaveBeenCalled();
  });

  it('git_op 无命中：无连接 → offline', () => {
    const result = registry.sendToFileCapableDevice(7, 'dev-1', wsEvent('file_op_request', 11, { requestId: 'r1' }), 'git_op');
    expect(result.status).toBe('offline');
  });
});
