import { describe, expect, it, vi } from 'vitest';
import { LocalToolSessionRegistry } from './local-tool-session-registry.js';
import type { SessionMapper, StreamingWsRegistry } from '../deps.js';

describe('LocalToolSessionRegistry', () => {
  it('resolvesUserFromMemorySessionRecordAndParentSession', async () => {
    const wsRegistry = { hasLocalClientConnection: vi.fn(), sendToLocalClients: vi.fn() } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const sessionMapper = { selectById: vi.fn() } as unknown as SessionMapper & { selectById: ReturnType<typeof vi.fn> };
    const registry = new LocalToolSessionRegistry(wsRegistry, sessionMapper);

    registry.setTargetForSession(1, 7);
    wsRegistry.hasLocalClientConnection.mockReturnValue(true);
    expect(await registry.getUserIdForSession(1)).toBe(7);
    expect(await registry.isConnected(1)).toBe(true);

    sessionMapper.selectById.mockResolvedValueOnce({ id: 2, userId: 8 });
    wsRegistry.hasLocalClientConnection.mockReturnValue(false);
    expect(await registry.getUserIdForSession(2)).toBe(8);
    expect(await registry.isConnected(2)).toBe(false);

    sessionMapper.selectById.mockResolvedValueOnce({ id: 3, sessionType: 'SUBAGENT', parentSessionId: 1 });
    expect(await registry.getUserIdForSession(3)).toBe(7);
    expect(await registry.getUserIdForSession(null)).toBeNull();
  });

  it('sendsCompletesAndFailsPendingToolRequests', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn().mockReturnValue(true),
      sendToLocalClients: vi.fn(),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const sessionMapper = { selectById: vi.fn() } as unknown as SessionMapper;
    const registry = new LocalToolSessionRegistry(wsRegistry, sessionMapper);
    registry.setTargetForSession(10, 7);

    const pending = await registry.sendToolRequest(10, 'read_file', '{"path":"a"}', '/repo', true, 'danger');
    expect(wsRegistry.sendToLocalClients).toHaveBeenCalled();
    const event = wsRegistry.sendToLocalClients.mock.calls[0][1] as { data: Record<string, unknown> };
    expect(pending.requestId).toBe(event.data.requestId);
    expect(event.data.dangerReason).toBe('danger');

    registry.completeToolRequest(10, pending.requestId!, '{"ok":true}');
    expect(await pending.future).toBe('{"ok":true}');

    const errorPending = await registry.sendToolRequest(10, 'shell', null as unknown as string, null, false, null);
    const errorEvent = wsRegistry.sendToLocalClients.mock.calls[1][1] as { data: Record<string, unknown> };
    registry.completeToolRequestError(10, String(errorEvent.data.requestId), 'bad "thing"');
    expect(await errorPending.future).toContain("bad 'thing'");
  });

  it('downgrades needApproval only when the actual executor connection reports yolo', async () => {
    const yoloSocket = { id: 'sock-yolo' };
    const plainSocket = { id: 'sock-plain' };
    let currentSocket: { id: string } | null = yoloSocket;
    const wsRegistry = {
      hasDeviceConnection: vi.fn().mockReturnValue(true),
      hasLocalClientConnection: vi.fn().mockReturnValue(true),
      getDeviceExecutorSocket: vi.fn(() => currentSocket),
      isConnectionAutoApprove: vi.fn((s: { id: string } | null) => s?.id === 'sock-yolo'),
      sendToDevice: vi.fn().mockReturnValue({ targetCount: 1, successCount: 1, failureCount: 0 }),
      sendToLocalClients: vi.fn(),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(10, 7, 'dev-a');

    const yolo = await registry.sendToolRequest(10, 'shell', '{}', '/repo', true, 'danger');
    expect(yolo.autoApproved).toBe(true);
    expect((wsRegistry.sendToDevice.mock.calls[0][2] as { data: Record<string, unknown> }).data.needApproval).toBe(false);

    currentSocket = plainSocket;
    const plain = await registry.sendToolRequest(10, 'shell', '{}', '/repo', true, 'danger');
    expect(plain.autoApproved).toBe(false);
    expect((wsRegistry.sendToDevice.mock.calls[1][2] as { data: Record<string, unknown> }).data.needApproval).toBe(true);

    // needApproval=false 的调用不产生自动放行标记
    currentSocket = yoloSocket;
    const noApproval = await registry.sendToolRequest(10, 'read_file', '{}', '/repo', false, null);
    expect(noApproval.autoApproved).toBe(false);

    // 未绑定设备（用户级广播）：保守不降级
    registry.setTargetForSession(11, 7, null);
    const unbound = await registry.sendToolRequest(11, 'shell', '{}', '/repo', true, null);
    expect(unbound.autoApproved).toBe(false);
    const unboundEvent = wsRegistry.sendToLocalClients.mock.calls.at(-1)![1] as { data: Record<string, unknown> };
    expect(unboundEvent.data.needApproval).toBe(true);
  });

  it('keeps approval when the primary executor socket is not writable and delivery falls back to another connection', async () => {
    const wsRegistry = {
      hasDeviceConnection: vi.fn().mockReturnValue(true),
      hasLocalClientConnection: vi.fn().mockReturnValue(true),
      getDeviceExecutorSocket: vi.fn().mockReturnValueOnce(null),
      isConnectionAutoApprove: vi.fn().mockReturnValue(true),
      sendToDevice: vi.fn().mockReturnValue({ targetCount: 1, successCount: 1, failureCount: 0 }),
      sendToLocalClients: vi.fn(),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(10, 7, 'dev-a');
    const pending = await registry.sendToolRequest(10, 'shell', '{}', '/repo', true, null);
    // dispatchedSocket 解析为 null（主执行连接不可写）→ 不降级，保守维持审批（即使回退连接自称 yolo）
    expect(pending.autoApproved).toBe(false);
    expect(wsRegistry.isConnectionAutoApprove).not.toHaveBeenCalled();
    const event = wsRegistry.sendToDevice.mock.calls[0][2] as { data: Record<string, unknown> };
    expect(event.data.needApproval).toBe(true);
  });

  it('ackToolRequestResolvesAckFutureWithoutCompletingTheRequest', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn().mockReturnValue(true),
      sendToLocalClients: vi.fn(),
    } as unknown as StreamingWsRegistry;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(10, 7);

    const pending = await registry.sendToolRequest(10, 'shell', '{}', '/repo', false, null);
    expect(pending.ackFuture).toBeDefined();
    let acked = false;
    let resultSettled = false;
    void pending.ackFuture!.then(() => { acked = true; });
    void pending.future.then(() => { resultSettled = true; });

    // 未知 requestId / 错会话 / 空参数不命中
    expect(registry.ackToolRequest(10, 'missing')).toBe(false);
    expect(registry.ackToolRequest(999, pending.requestId!)).toBe(false);
    expect(registry.ackToolRequest(null, pending.requestId!)).toBe(false);

    expect(registry.ackToolRequest(10, pending.requestId!)).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(acked).toBe(true);
    // ack 只是「执行端已接手」，不结束请求：future 仍等最终结果
    expect(resultSettled).toBe(false);
    registry.completeToolRequest(10, pending.requestId!, '{"ok":true}');
    expect(await pending.future).toBe('{"ok":true}');
    // 已完成的请求再 ack 不命中
    expect(registry.ackToolRequest(10, pending.requestId!)).toBe(false);
  });

  it('timeoutFailsOnlyMatchingRequestLeavingSiblingPending', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn().mockReturnValue(true),
      sendToLocalClients: vi.fn(),
    } as unknown as StreamingWsRegistry;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(10, 7);
    const first = await registry.sendToolRequest(10, 'read_file', '{}', '/repo', false, null);
    const second = await registry.sendToolRequest(10, 'shell', '{}', '/repo', false, null);
    registry.completeToolRequestError(10, first.requestId!, 'Local tool execution timed out after 1 seconds');
    expect(await first.future).toContain('timed out');
    let secondDone = false;
    void second.future.then(() => { secondDone = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(secondDone).toBe(false);
    registry.completeToolRequest(10, second.requestId!, '{"ok":true}');
    expect(await second.future).toBe('{"ok":true}');
  });

  it('unregisteredOrDisconnectedSessionsReturnErrorAndReregistrationFailsPending', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn().mockReturnValue(true),
      sendToLocalClients: vi.fn(),
    } as unknown as StreamingWsRegistry;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    expect(await (await registry.sendToolRequest(1, 'tool', '{}', null, false, null)).future).toContain('本地执行端未连接');

    registry.setTargetForSession(1, 7);
    const pending = await registry.sendToolRequest(1, 'tool', '{}', null, false, null);
    registry.setTargetForSession(1, 8);
    expect(await pending.future).toContain('re-registered');

    registry.setTargetForSession(2, 8);
    const pendingForUser = await registry.sendToolRequest(2, 'tool', '{}', null, false, null);
    registry.failAllForUser(8);
    expect(await pendingForUser.future).toContain('User disconnected');

    registry.setTargetForSession(3, 9);
    const pendingForSession = await registry.sendToolRequest(3, 'tool', '{}', null, false, null);
    registry.removeSession(3);
    expect(await pendingForSession.future).toContain('Session unregistered');
    registry.completeToolRequest(3, 'missing', '{}');
    registry.completeToolRequestError(3, 'missing', 'err');
    registry.failAllForSession(3);
  });

  it('toolExecutePayloadCarriesApprovalHintOnlyWhenPresent', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn().mockReturnValue(true),
      sendToLocalClients: vi.fn(),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(10, 7);

    const hint = { ruleType: 'SHELL_PREFIX' as const, ruleValue: 'npm run', label: '本会话总是允许以 npm run 开头的命令' };
    await registry.sendToolRequest(10, 'shell', '{"command":"npm run build"}', null, true, null, hint);
    const withHint = wsRegistry.sendToLocalClients.mock.calls[0][1] as { data: Record<string, unknown> };
    expect(withHint.data.approvalHint).toEqual(hint);

    await registry.sendToolRequest(10, 'shell', '{}', null, true, null);
    const withoutHint = wsRegistry.sendToLocalClients.mock.calls[1][1] as { data: Record<string, unknown> };
    expect('approvalHint' in withoutHint.data).toBe(false);
  });

  it('routesToBoundDeviceAndChecksDeviceReachability', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn().mockReturnValue(true),
      hasDeviceConnection: vi.fn().mockReturnValue(true),
      sendToLocalClients: vi.fn(),
      sendToDevice: vi.fn(() => ({ targetCount: 1, successCount: 1, failureCount: 0 })),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(10, 7, 'dev-a');
    expect(await registry.isConnected(10)).toBe(true);
    expect(wsRegistry.hasDeviceConnection).toHaveBeenCalledWith(7, 'dev-a');

    await registry.sendToolRequest(10, 'read_file', '{}', '/repo', false, null);
    expect(wsRegistry.sendToDevice).toHaveBeenCalledWith(7, 'dev-a', expect.objectContaining({ type: 'tool_execute' }));
    expect(wsRegistry.sendToLocalClients).not.toHaveBeenCalled();

    wsRegistry.hasDeviceConnection.mockReturnValue(false);
    expect(await registry.isConnected(10)).toBe(false);
    const offline = await registry.sendToolRequest(10, 'shell', '{}', null, false, null);
    expect(await offline.future).toContain('本地执行端未连接');
  });

  it('keepsExistingDeviceBindingWhenTargetIsRefreshedWithNull', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn(() => true),
      hasDeviceConnection: vi.fn(() => true),
      sendToLocalClients: vi.fn(),
      sendToDevice: vi.fn(() => ({ targetCount: 1, successCount: 1, failureCount: 0 })),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(10, 7, 'dev-a');
    registry.setTargetForSession(10, 7, null);
    await registry.sendToolRequest(10, 'read_file', '{}', '/repo', false, null);
    expect(wsRegistry.sendToDevice).toHaveBeenCalledWith(7, 'dev-a', expect.anything());
    expect(wsRegistry.sendToLocalClients).not.toHaveBeenCalled();
  });

  it('failsOnlyRequestsBoundToDisconnectedDevice', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn(() => true),
      hasDeviceConnection: vi.fn(() => true),
      sendToLocalClients: vi.fn(),
      sendToDevice: vi.fn(() => ({ targetCount: 1, successCount: 1, failureCount: 0 })),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(10, 7, 'dev-a');
    registry.setTargetForSession(11, 7, 'dev-b');
    const a = await registry.sendToolRequest(10, 'tool', '{}', null, false, null);
    const b = await registry.sendToolRequest(11, 'tool', '{}', null, false, null);
    registry.failAllForDevice(7, 'dev-a');
    expect(await a.future).toContain('Device disconnected');
    let bDone = false;
    void b.future.then(() => { bDone = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(bDone).toBe(false);
    registry.completeToolRequest(11, b.requestId!, '{"ok":true}');
    expect(await b.future).toBe('{"ok":true}');
  });

  it('failsOnlyRequestsDispatchedToTheClosingSocket', async () => {
    const socketA = { id: 'ws-a' };
    const socketB = { id: 'ws-b' };
    let executor: { id: string } | null = socketA;
    const wsRegistry = {
      hasLocalClientConnection: vi.fn(() => true),
      hasDeviceConnection: vi.fn(() => true),
      sendToLocalClients: vi.fn(),
      sendToDevice: vi.fn(() => ({ targetCount: 1, successCount: 1, failureCount: 0 })),
      getDeviceExecutorSocket: vi.fn(() => executor),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(10, 7, 'dev-a');

    const onA = await registry.sendToolRequest(10, 'read_file', '{}', '/repo', false, null);
    // 执行连接交接给同设备新连接 B：之后的请求下发到 B
    executor = socketB;
    const onB = await registry.sendToolRequest(10, 'shell', '{}', '/repo', false, null);

    // B 断开只失败 B 上的请求；A 上在途的请求仍在执行，不能被误杀
    registry.failAllForSocket(socketB);
    expect(await onB.future).toContain('Device disconnected');
    let aDone = false;
    void onA.future.then(() => { aDone = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(aDone).toBe(false);

    // A 断开后其请求才失败
    registry.failAllForSocket(socketA);
    expect(await onA.future).toContain('Device disconnected');
  });

  it('delivery_read 认领连接后按 socketId 定向投递（不再广播）', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn(() => true),
      hasDeviceConnection: vi.fn(() => false),
      sendToLocalClients: vi.fn(),
      sendToDevice: vi.fn(() => ({ targetCount: 0, successCount: 0, failureCount: 0 })),
      sendToLocalSocket: vi.fn(() => true),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const sessionMapper = { selectById: vi.fn(async () => ({ id: 10, userId: 7, targetDeviceId: null })) };
    const registry = new LocalToolSessionRegistry(wsRegistry, sessionMapper as unknown as SessionMapper);

    const pending = await registry.sendDeliveryReadRequest(
      10, { action: 'read', streamId: 's1', offset: 0, length: 512 }, { socketId: 'ws-a' },
    );
    expect(pending.requestId).not.toBeNull();
    expect(wsRegistry.sendToLocalSocket).toHaveBeenCalledWith(7, 'ws-a', expect.anything());
    expect(wsRegistry.sendToLocalClients).not.toHaveBeenCalled();
    // 断线失败按连接 id 匹配：定向投递只记了 id，引用比较会漏掉、白等超时
    registry.failAllForSocket({ id: 'ws-a' });
    expect(await pending.future).toContain('Device disconnected');
  });

  it('registry 不提供 sendToLocalSocket 时退回广播，不误判执行端离线', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn(() => true),
      hasDeviceConnection: vi.fn(() => false),
      sendToLocalClients: vi.fn(),
      sendToDevice: vi.fn(() => ({ targetCount: 0, successCount: 0, failureCount: 0 })),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const sessionMapper = { selectById: vi.fn(async () => ({ id: 10, userId: 7, targetDeviceId: null })) };
    const registry = new LocalToolSessionRegistry(wsRegistry, sessionMapper as unknown as SessionMapper);

    const pending = await registry.sendDeliveryReadRequest(
      10, { action: 'read', streamId: 's1' }, { socketId: 'ws-a' },
    );
    expect(pending.requestId).not.toBeNull();
    expect(wsRegistry.sendToLocalClients).toHaveBeenCalledTimes(1);
  });

  it('resolvesBoundDeviceFromDbWhenMemoryIsEmpty', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn(() => false),
      hasDeviceConnection: vi.fn(() => true),
      sendToLocalClients: vi.fn(),
      sendToDevice: vi.fn(() => ({ targetCount: 1, successCount: 1, failureCount: 0 })),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const sessionMapper = { selectById: vi.fn(async () => ({ id: 20, userId: 7, targetDeviceId: 'dev-db' })) };
    const registry = new LocalToolSessionRegistry(wsRegistry, sessionMapper as unknown as SessionMapper);
    expect(await registry.isConnected(20)).toBe(true);
    await registry.sendToolRequest(20, 'tool', '{}', null, false, null);
    expect(wsRegistry.sendToDevice).toHaveBeenCalledWith(7, 'dev-db', expect.anything());
    expect(wsRegistry.sendToLocalClients).not.toHaveBeenCalled();
  });

  // 线上事故回归（2026-11-10 会话 2316）：桌面端 WS 闪断后 mao-agent 重连抢走执行连接，
  // 但其 LocalExecutor 不处理该会话 → 帧进了黑洞。此前 sendToDevice 的成功数被丢弃，
  // 调用方只看到「在线」就开等，白等 900s 才超时。现在零投递必须立即回错。
  it('failsImmediatelyWhenDeviceDispatchDeliversToNobody', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn(() => true),
      hasDeviceConnection: vi.fn(() => true),
      sendToLocalClients: vi.fn(),
      // 半死连接：readyState 判定通过，但 send 实际零成功
      sendToDevice: vi.fn(() => ({ targetCount: 1, successCount: 0, failureCount: 1 })),
      getDeviceExecutorSocket: vi.fn(() => ({ id: 'ws-dead' })),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(30, 7, 'dev-dead');

    const pending = await registry.sendToolRequest(30, 'shell', '{}', null, false, null);
    // requestId 必须为 null：调用方据此跳过审批登记，不会留下孤儿审批
    expect(pending.requestId).toBeNull();
    expect(await pending.future).toContain('本地执行端未连接');
    // pending 表不得残留：否则后续 failAllForSocket 会二次 resolve 同一条
    expect((registry as unknown as { pendingRequests: Map<number, Map<string, unknown>> }).pendingRequests.get(30)?.size ?? 0).toBe(0);
  });

  it('doesNotLeakPendingEntryWhenDeviceHasNoExecutorSocket', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn(() => true),
      hasDeviceConnection: vi.fn(() => true),
      sendToLocalClients: vi.fn(),
      sendToDevice: vi.fn(() => ({ targetCount: 0, successCount: 0, failureCount: 0 })),
      getDeviceExecutorSocket: vi.fn(() => null),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(31, 7, 'dev-none');
    const pending = await registry.sendToolRequest(31, 'shell', '{}', null, false, null);
    expect(pending.requestId).toBeNull();
    expect(await pending.future).toContain('本地执行端未连接');
  });

  it('keepsPendingWhenDeviceDispatchSucceeds', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn(() => true),
      hasDeviceConnection: vi.fn(() => true),
      sendToLocalClients: vi.fn(),
      sendToDevice: vi.fn(() => ({ targetCount: 1, successCount: 1, failureCount: 0 })),
      getDeviceExecutorSocket: vi.fn(() => ({ id: 'ws-live' })),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(32, 7, 'dev-ok');
    const pending = await registry.sendToolRequest(32, 'shell', '{}', null, false, null);
    expect(pending.requestId).not.toBeNull();
    registry.completeToolRequest(32, pending.requestId!, '{"ok":true}');
    expect(await pending.future).toBe('{"ok":true}');
  });

  // 方案 2026-11-18：LOCAL 正文图片按需委托读取——sendFileRequest 与 sendToolRequest 共用簿记
  it('sendFileRequestDispatchesFileFetchFrameAndReusesBookkeeping', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn(() => true),
      hasDeviceConnection: vi.fn(() => true),
      sendToLocalClients: vi.fn(),
      sendToDevice: vi.fn(() => ({ targetCount: 1, successCount: 1, failureCount: 0 })),
      getDeviceExecutorSocket: vi.fn(() => ({ id: 'ws-live' })),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(40, 7, 'dev-a');

    const pending = await registry.sendFileRequest(40, 'screenshots/a.png', '/repo');
    expect(wsRegistry.sendToDevice).toHaveBeenCalledWith(7, 'dev-a', expect.objectContaining({ type: 'file_fetch' }));
    const event = wsRegistry.sendToDevice.mock.calls[0][2] as { data: Record<string, unknown> };
    expect(event.data.path).toBe('screenshots/a.png');
    expect(event.data.workspace).toBe('/repo');
    expect('needApproval' in event.data).toBe(false);
    expect('toolName' in event.data).toBe(false);

    // 拼装完成后经 completeToolRequest 回填（LocalFileFetchService 的完成路径）
    registry.completeToolRequest(40, pending.requestId!, '{"base64":"aGk="}');
    expect(await pending.future).toBe('{"base64":"aGk="}');

    // 绑定设备离线：file fetch 专属文案（与工具文案区分）
    wsRegistry.hasDeviceConnection.mockReturnValue(false);
    const offline = await registry.sendFileRequest(40, 'a.png', '/repo');
    expect(offline.requestId).toBeNull();
    expect(await offline.future).toContain('本地执行端未连接，无法读取本地文件');
  });

  it('sendFileRequestUserBroadcastFailsAllOnDisconnect', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn(() => true),
      sendToLocalClients: vi.fn(),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(41, 7);
    const pending = await registry.sendFileRequest(41, 'a.png', '/repo');
    expect(wsRegistry.sendToLocalClients).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'file_fetch' }));
    registry.failAllForSocket({ id: 'ws-x' }); // 该连接没有在途请求，不误杀
    let done = false;
    void pending.future.then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    registry.completeToolRequest(41, pending.requestId!, '{"base64":"aGk="}');
    expect(await pending.future).toBe('{"base64":"aGk="}');
  });

  it('sendToolRequestCarriesSessionShellEnv', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn().mockReturnValue(true),
      sendToLocalClients: vi.fn(),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(10, 7);
    const build = vi.fn(async () => ({ sessionId: 10, env: { MAO_TOKEN: 'shell-jwt' }, unset: [] }));
    registry.shellEnvBuilder = { build };

    await registry.sendToolRequest(10, 'shell', '{"command":"ls"}', '/repo', false, null);
    expect(build).toHaveBeenCalledWith({ userId: 7, sessionId: 10, workspace: '/repo' });
    const event = wsRegistry.sendToLocalClients.mock.calls[0][1] as { data: Record<string, unknown> };
    expect(event.data.env).toEqual({ sessionId: 10, env: { MAO_TOKEN: 'shell-jwt' }, unset: [] });
  });

  it('sendToolRequestOmitsEnvWhenBuilderMissingOrFailing', async () => {
    const wsRegistry = {
      hasLocalClientConnection: vi.fn().mockReturnValue(true),
      sendToLocalClients: vi.fn(),
    } as unknown as StreamingWsRegistry & Record<string, ReturnType<typeof vi.fn>>;
    const registry = new LocalToolSessionRegistry(wsRegistry, { selectById: vi.fn() } as unknown as SessionMapper);
    registry.setTargetForSession(10, 7);

    // 未装配（旧装配 / 单测）：帧里没有 env 字段，执行端按本机环境降级
    await registry.sendToolRequest(10, 'shell', '{}', '/repo', false, null);
    const without = wsRegistry.sendToLocalClients.mock.calls[0][1] as { data: Record<string, unknown> };
    expect('env' in without.data).toBe(false);

    // 构建抛错同样只跳过，不阻断工具派发
    registry.shellEnvBuilder = { build: vi.fn(async () => { throw new Error('db down'); }) };
    await registry.sendToolRequest(10, 'shell', '{}', '/repo', false, null);
    const failed = wsRegistry.sendToLocalClients.mock.calls[1][1] as { data: Record<string, unknown> };
    expect('env' in failed.data).toBe(false);
    expect(failed.data.toolName).toBe('shell');
  });
});
