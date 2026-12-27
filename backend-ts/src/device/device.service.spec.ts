import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import {
  DeviceService,
  effectiveDeviceName,
  isWorkspaceCompatibleWithPlatform,
  normalizeDeviceDisplayName,
  normalizeWorkspacePath,
  type DevicePresence,
} from './device.service.js';
import type { DeviceRepository, UserLocalDeviceRow } from './device.repository.js';
import type { LocalWorkspaceSummaryRow } from '../session/types.js';

function row(overrides: Partial<UserLocalDeviceRow> = {}): UserLocalDeviceRow {
  return {
    id: 1,
    userId: 7,
    deviceId: 'dev-a',
    deviceName: 'Mac A',
    customName: null,
    platform: 'darwin',
    clientVersion: '0.0.1',
    lastClientType: 'electron',
    defaultWorkspace: '/Users/ada/.mao/workspaces/default',
    shellPath: '/bin/zsh',
    osVersion: 'Darwin 24',
    lastSeenAt: '2026-12-23 10:00:00',
    createdAt: '2026-12-23 10:00:00',
    updatedAt: '2026-12-23 10:00:00',
    ...overrides,
  };
}

function presence(overrides: Partial<DevicePresence> = {}): DevicePresence {
  return {
    hasDeviceConnection: () => true,
    getExecutorClientType: () => 'electron',
    canCreateLocal: () => true,
    listOnlineClients: () => [],
    ...overrides,
  };
}

describe('DeviceService', () => {
  it('normalizeWorkspacePath 去掉末尾分隔符，根路径除外', () => {
    expect(normalizeWorkspacePath('/Users/ada/proj/')).toBe('/Users/ada/proj');
    expect(normalizeWorkspacePath('/')).toBe('/');
  });

  it('列表按在线优先，current 只看查询参数 deviceId', async () => {
    const repo = {
      listByUser: vi.fn(async () => [
        row({ deviceId: 'off', lastSeenAt: '2026-12-23 12:00:00' }),
        row({ deviceId: 'on', lastSeenAt: '2026-12-23 09:00:00' }),
      ]),
    } as unknown as DeviceRepository;
    const service = new DeviceService(repo, presence({
      hasDeviceConnection: (_u, id) => id === 'on',
      canCreateLocal: (_u, id) => id === 'on',
    }), { listByDevice: async () => [] });
    const vo = await service.listMine(7, 'on');
    expect(vo.localDevices.map((d) => d.deviceId)).toEqual(['on', 'off']);
    expect(vo.localDevices[0].current).toBe(true);
    expect(vo.localDevices[0].canCreateLocal).toBe(true);
    expect(vo.localDevices[1].removable).toBe(true);
  });

  it('列表展示重命名后的设备名，未重命名回落自报 hostname', async () => {
    const repo = {
      listByUser: vi.fn(async () => [
        row({ deviceId: 'renamed', deviceName: 'MacBook-Pro.local', customName: '书房 Mac' }),
        row({ deviceId: 'plain', deviceName: 'USER-PC', customName: null }),
      ]),
    } as unknown as DeviceRepository;
    const service = new DeviceService(repo, presence(), { listByDevice: async () => [] });
    const vo = await service.listMine(7, null);
    expect(vo.localDevices.map((d) => [d.deviceId, d.deviceName])).toEqual([
      ['renamed', '书房 Mac'],
      ['plain', 'USER-PC'],
    ]);
    expect(effectiveDeviceName(row({ customName: '   ' }))).toBe('Mac A');
  });

  it('设备显示名规范化：trim + NFC，拒绝空 / 控制字符 / 超长 / 非字符串', () => {
    expect(normalizeDeviceDisplayName('  Cafe\u0301  ')).toBe('Café');
    expect(() => normalizeDeviceDisplayName('   ')).toThrow('设备名称不能为空');
    expect(() => normalizeDeviceDisplayName(123)).toThrow('设备名称不能为空');
    expect(() => normalizeDeviceDisplayName('bad\nname')).toThrow('控制字符');
    expect(() => normalizeDeviceDisplayName('x'.repeat(65))).toThrow('64');
  });

  it('重命名写 custom_name 并同步会话快照与在线注册表广播', async () => {
    const repo = {
      findByUserAndDevice: vi.fn()
        .mockResolvedValueOnce(row())
        .mockResolvedValueOnce(row({ customName: '书房 Mac' })),
      updateCustomName: vi.fn(async () => 1),
    } as unknown as DeviceRepository;
    const updateSessionSnapshots = vi.fn(async () => undefined);
    const notifyRenamed = vi.fn();
    const service = new DeviceService(
      repo,
      presence(),
      { listByDevice: async () => [] },
      { updateSessionSnapshots, notifyRenamed },
    );
    const vo = await service.renameMine(7, 'dev-a', ' 书房 Mac ', 'dev-a');
    expect(repo.updateCustomName).toHaveBeenCalledWith(7, 'dev-a', '书房 Mac');
    expect(updateSessionSnapshots).toHaveBeenCalledWith(7, 'dev-a', '书房 Mac');
    expect(notifyRenamed).toHaveBeenCalledWith(7, 'dev-a', '书房 Mac');
    expect(vo.deviceName).toBe('书房 Mac');
    expect(vo.current).toBe(true);
  });

  it('重命名拒绝非法名称与不存在的设备', async () => {
    const repo = {
      findByUserAndDevice: vi.fn(async () => row()),
      updateCustomName: vi.fn(async () => 1),
    } as unknown as DeviceRepository;
    const service = new DeviceService(repo, presence(), { listByDevice: async () => [] });
    await expect(service.renameMine(7, 'dev-a', '')).rejects.toMatchObject({
      code: ErrorCode.PARAM_INVALID.code,
    });
    expect(repo.updateCustomName).not.toHaveBeenCalled();

    const missingRepo = { findByUserAndDevice: vi.fn(async () => null) } as unknown as DeviceRepository;
    const missingService = new DeviceService(missingRepo, presence(), { listByDevice: async () => [] });
    await expect(missingService.renameMine(7, 'missing', '新名字')).rejects.toMatchObject({
      code: ErrorCode.DEVICE_NOT_FOUND.code,
    });
  });

  it('WS 重新登记返回生效显示名：重命名过用自定义名，否则回落自报名', async () => {
    const input = {
      userId: 7,
      deviceId: 'dev-a',
      deviceName: 'MacBook-Pro.local',
      platform: 'darwin',
      clientVersion: '0.0.1',
      lastClientType: 'electron' as const,
      defaultWorkspace: null,
      shellPath: null,
      osVersion: null,
    };
    const renamedRepo = {
      upsert: vi.fn(async () => undefined),
      findByUserAndDevice: vi.fn(async () => row({ customName: '书房 Mac' })),
    } as unknown as DeviceRepository;
    await expect(
      new DeviceService(renamedRepo, presence(), { listByDevice: async () => [] }).upsertFromAuth(input),
    ).resolves.toBe('书房 Mac');

    const plainRepo = {
      upsert: vi.fn(async () => undefined),
      findByUserAndDevice: vi.fn(async () => row({ deviceName: 'MacBook-Pro.local', customName: null })),
    } as unknown as DeviceRepository;
    await expect(
      new DeviceService(plainRepo, presence(), { listByDevice: async () => [] }).upsertFromAuth(input),
    ).resolves.toBe('MacBook-Pro.local');
  });

  it('在线设备不能移除', async () => {
    const repo = {
      findByUserAndDevice: vi.fn(async () => row()),
      deleteByUserAndDevice: vi.fn(),
    } as unknown as DeviceRepository;
    const service = new DeviceService(repo, presence(), { listByDevice: async () => [] });
    await expect(service.removeMine(7, 'dev-a')).rejects.toMatchObject({
      code: ErrorCode.PARAM_INVALID.code,
    });
    expect(repo.deleteByUserAndDevice).not.toHaveBeenCalled();
  });

  it('默认目录尚无会话时补一条可选条目', async () => {
    const repo = {
      findByUserAndDevice: vi.fn(async () => row()),
    } as unknown as DeviceRepository;
    const service = new DeviceService(repo, presence(), { listByDevice: async () => [] });
    const items = await service.listDeviceWorkspaces(7, 'dev-a');
    expect(items).toEqual([expect.objectContaining({
      workspace: '/Users/ada/.mao/workspaces/default',
      name: '默认目录',
      sessionCount: 0,
      isDefault: true,
      isGit: false,
    })]);
  });

  it('按目标设备平台过滤工作区：旧数据里绑错的跨平台路径不展示', async () => {
    const repo = {
      findByUserAndDevice: vi.fn(async () => row()),
    } as unknown as DeviceRepository;
    const summaries: LocalWorkspaceSummaryRow[] = [
      {
        workspace: '/Users/ada/proj',
        sessionCount: 2,
        activeSessions: 2,
        archivedSessions: 0,
        lastActiveAt: '2026-12-23 10:00:00',
        targetDeviceId: 'dev-a',
        targetDeviceName: 'Mac A',
        platform: 'darwin',
        shellPath: '/bin/zsh',
        osVersion: 'Darwin 24',
        isGit: 0,
      },
      {
        workspace: 'D:\\Projects\\AiProjects\\windows',
        sessionCount: 1,
        activeSessions: 1,
        archivedSessions: 0,
        lastActiveAt: '2026-12-23 09:00:00',
        targetDeviceId: 'dev-a',
        targetDeviceName: 'Mac A',
        platform: null,
        shellPath: null,
        osVersion: null,
        isGit: 0,
      },
    ];
    const service = new DeviceService(repo, presence(), { listByDevice: async () => summaries });
    const items = await service.listDeviceWorkspaces(7, 'dev-a');
    expect(items.map((item) => item.workspace)).toEqual([
      '/Users/ada/.mao/workspaces/default',
      '/Users/ada/proj',
    ]);
  });

  it('isWorkspaceCompatibleWithPlatform 按平台形态判定，未知平台不过滤', () => {
    expect(isWorkspaceCompatibleWithPlatform('/Users/ada', 'darwin')).toBe(true);
    expect(isWorkspaceCompatibleWithPlatform('D:\\Projects\\x', 'darwin')).toBe(false);
    expect(isWorkspaceCompatibleWithPlatform('D:\\Projects\\x', 'win32')).toBe(true);
    expect(isWorkspaceCompatibleWithPlatform('\\\\server\\share', 'win32')).toBe(true);
    expect(isWorkspaceCompatibleWithPlatform('/Users/ada', 'win32')).toBe(false);
    expect(isWorkspaceCompatibleWithPlatform('/home/a', 'linux')).toBe(true);
    expect(isWorkspaceCompatibleWithPlatform('/home/a', null)).toBe(true);
  });

  it('远程创建拒绝不在白名单的路径，并回设备快照', async () => {
    const repo = {
      findByUserAndDevice: vi.fn(async () => row()),
    } as unknown as DeviceRepository;
    const summaries: LocalWorkspaceSummaryRow[] = [{
      workspace: '/Users/ada/proj',
      sessionCount: 2,
      activeSessions: 2,
      archivedSessions: 0,
      lastActiveAt: '2026-12-23 10:00:00',
      targetDeviceId: 'dev-a',
      targetDeviceName: 'Mac A',
      platform: 'darwin',
      shellPath: '/bin/zsh',
      osVersion: 'Darwin 24',
      isGit: 1,
    }];
    const service = new DeviceService(repo, presence(), { listByDevice: async () => summaries });
    await expect(service.assertHttpLocalCreate({
      userId: 7, source: 'web', targetDeviceId: 'dev-a', workspace: '/tmp/evil',
    })).rejects.toBeInstanceOf(BusinessException);

    const snapshot = await service.assertHttpLocalCreate({
      userId: 7, source: 'web', targetDeviceId: 'dev-a', workspace: '/Users/ada/proj/',
    });
    expect(snapshot).toMatchObject({
      targetDeviceName: 'Mac A',
      platform: 'darwin',
      shell: '/bin/zsh',
      osVersion: 'Darwin 24',
      isGit: true,
      workspace: '/Users/ada/proj',
    });
  });

  it('desktop/cli 本机新建豁免白名单；无 targetDeviceId 保持惰性认领', async () => {
    const service = new DeviceService(
      { findByUserAndDevice: vi.fn() } as unknown as DeviceRepository,
      presence(),
      { listByDevice: async () => [] },
    );
    await expect(service.assertHttpLocalCreate({
      userId: 7, source: 'desktop', targetDeviceId: 'dev-a', currentDeviceId: 'dev-a',
      workspace: '/Users/ada/new-dir',
    })).resolves.toBeNull();
    await expect(service.assertHttpLocalCreate({
      userId: 7, source: 'cli', targetDeviceId: 'dev-a', workspace: '/Users/ada/new-dir',
    })).resolves.toBeNull();
    await expect(service.assertHttpLocalCreate({
      userId: 7, source: 'web', targetDeviceId: null, workspace: '/Users/ada/old',
    })).resolves.toBeNull();
  });

  it('桌面给其他设备远程新建仍走白名单并回设备快照', async () => {
    const repo = {
      findByUserAndDevice: vi.fn(async () => row()),
    } as unknown as DeviceRepository;
    const summaries: LocalWorkspaceSummaryRow[] = [{
      workspace: '/Users/ada/proj',
      sessionCount: 2,
      activeSessions: 2,
      archivedSessions: 0,
      lastActiveAt: '2026-12-23 10:00:00',
      targetDeviceId: 'dev-a',
      targetDeviceName: 'Mac A',
      platform: 'darwin',
      shellPath: '/bin/zsh',
      osVersion: 'Darwin 24',
      isGit: 1,
    }];
    const service = new DeviceService(repo, presence(), { listByDevice: async () => summaries });
    await expect(service.assertHttpLocalCreate({
      userId: 7, source: 'desktop', targetDeviceId: 'dev-a', currentDeviceId: 'dev-b',
      workspace: '/tmp/evil',
    })).rejects.toBeInstanceOf(BusinessException);

    const snapshot = await service.assertHttpLocalCreate({
      userId: 7, source: 'desktop', targetDeviceId: 'dev-a', currentDeviceId: 'dev-b',
      workspace: '/Users/ada/proj/',
    });
    expect(snapshot).toMatchObject({
      targetDeviceName: 'Mac A',
      platform: 'darwin',
      workspace: '/Users/ada/proj',
      isGit: true,
    });
  });

  it('仅附着 CLI 在线时远程创建被拒绝', async () => {
    const repo = {
      findByUserAndDevice: vi.fn(async () => row({ lastClientType: 'cli' })),
    } as unknown as DeviceRepository;
    const service = new DeviceService(repo, presence({
      canCreateLocal: () => false,
      getExecutorClientType: () => 'cli',
    }), { listByDevice: async () => [] });
    await expect(service.assertHttpLocalCreate({
      userId: 7, source: 'android', targetDeviceId: 'dev-a',
      workspace: '/Users/ada/.mao/workspaces/default',
    })).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
  });
});
