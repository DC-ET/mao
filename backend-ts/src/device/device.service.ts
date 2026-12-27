import type {
  DeviceLocalWorkspaceVo,
  LocalDeviceClientType,
  MyDevicesVo,
  MyLocalDeviceVo,
  MyOnlineClientVo,
  OnlineClientType,
} from '@mao/contracts';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { javaLocalDateTimeString } from '../common/datetime.js';
import type { LocalWorkspaceSummaryRow } from '../session/types.js';
import type { DeviceRepository, DeviceUpsertInput, UserLocalDeviceRow } from './device.repository.js';

export const LOCAL_MULTI_SESSION_CAPABILITY = 'local_multi_session';

export interface DevicePresence {
  hasDeviceConnection(userId: number, deviceId: string): boolean;
  getExecutorClientType(userId: number, deviceId: string): LocalDeviceClientType | null;
  canCreateLocal(userId: number, deviceId: string): boolean;
  listOnlineClients(userId: number): MyOnlineClientVo[];
}

export interface DeviceWorkspaceSource {
  listByDevice(userId: number, deviceId: string): Promise<LocalWorkspaceSummaryRow[]>;
}

/**
 * 设备重命名后的名称传播出口（可选注入，旧测试桩可不提供）：
 * - updateSessionSnapshots：把该用户已绑定此设备的会话设备名快照（含边路 / 子代理会话）改成新名；
 * - notifyRenamed：更新在线连接注册表里的设备名，并向客户端广播 device_status / 刷新待审批卡片。
 */
export interface DeviceRenameSync {
  updateSessionSnapshots(userId: number, deviceId: string, deviceName: string): Promise<void>;
  notifyRenamed?(userId: number, deviceId: string, deviceName: string): void;
}

/** 设备显示名长度上限（按 Unicode 码点计，与 target_device_name / custom_name 列宽留足余量）。 */
export const DEVICE_DISPLAY_NAME_MAX_LEN = 64;

/**
 * 规范化用户输入的设备显示名：trim → NFC → 校验。空串、控制字符、超长均拒绝。
 * 与工作区命名口径一致（先 NFC 再校验落库），避免组合字符在两端呈现分裂。
 */
export function normalizeDeviceDisplayName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '设备名称不能为空');
  }
  const value = raw.trim().normalize('NFC');
  if (value === '') {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '设备名称不能为空');
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '设备名称不能包含换行或控制字符');
  }
  if (Array.from(value).length > DEVICE_DISPLAY_NAME_MAX_LEN) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID,
      `设备名称不能超过 ${DEVICE_DISPLAY_NAME_MAX_LEN} 个字符`,
    );
  }
  return value;
}

/** 设备显示名：用户重命名过的优先，否则落回设备自报名称（hostname）。 */
export function effectiveDeviceName(row: Pick<UserLocalDeviceRow, 'deviceName' | 'customName'>): string {
  const custom = row.customName?.trim();
  return custom != null && custom !== '' ? custom : row.deviceName;
}

export interface RemoteLocalCreateInput {
  userId: number;
  source: string | null | undefined;
  targetDeviceId: string | null;
  /** 发起端本机设备。HTTP 无法从 JWT 推断本机，新桌面 / CLI 创建时上报。 */
  currentDeviceId?: string | null;
  workspace: string | null | undefined;
}

export interface RemoteLocalCreateSnapshot {
  targetDeviceName: string;
  platform: string | null;
  shell: string | null;
  osVersion: string | null;
  isGit: boolean;
  workspace: string;
}

const ONLINE_CLIENT_TYPES = new Set<OnlineClientType>(['browser', 'android', 'embed']);

export function normalizeWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '/' || /^[A-Za-z]:[\\/]?$/.test(trimmed)) {
    return trimmed.replace(/[\\/]+$/, (m) => (trimmed.startsWith('/') ? '/' : m[0] ?? ''));
  }
  return trimmed.replace(/[\\/]+$/, '');
}

export function isAbsoluteLocalPath(raw: string): boolean {
  const value = raw.trim();
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value);
}

/**
 * 工作区路径是否符合目标设备的平台形态。
 * 设备筛选上线前的旧会话里存在 Windows 路径被绑定到 macOS 设备的脏数据（反之亦然），
 * 按设备列工作区时按平台形状过滤掉，避免切到一台设备却看到另一平台的目录。
 * 平台未知时不参与过滤（宁可展示也不误伤）。
 */
export function isWorkspaceCompatibleWithPlatform(
  workspace: string,
  platform: string | null | undefined,
): boolean {
  const value = workspace.trim();
  if (value === '') return false;
  if (platform == null || platform === '') return true;
  const p = platform.toLowerCase();
  const isWindowsPath = /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
  // 先判 darwin：'darwin' 里也含 'win'，顺序反了会把 macOS 当 Windows
  if (p.includes('darwin') || p.includes('mac') || p.includes('linux')) return value.startsWith('/');
  if (p.includes('win')) return isWindowsPath;
  return true;
}

export function parseOptionalDeviceField(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value === '' || value.length > maxLen) return null;
  return value;
}

export function parseDefaultWorkspace(raw: unknown): string | null {
  const value = parseOptionalDeviceField(raw, 512);
  if (value == null || !isAbsoluteLocalPath(value)) return null;
  return value;
}

function workspaceTailName(workspace: string): string {
  const parts = workspace.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || workspace;
}

function asClientType(raw: string): LocalDeviceClientType {
  return raw === 'cli' ? 'cli' : 'electron';
}

export class DeviceService {
  constructor(
    private readonly repo: DeviceRepository,
    private readonly presence: DevicePresence,
    private readonly workspaces: DeviceWorkspaceSource,
    private readonly renameSync?: DeviceRenameSync,
  ) {}

  /** 登记设备并返回生效显示名（设备重命名后返回用户自定义名，供 WS 注册与广播使用）。 */
  async upsertFromAuth(input: DeviceUpsertInput): Promise<string> {
    await this.repo.upsert(input);
    const stored = await this.repo.findByUserAndDevice(input.userId, input.deviceId);
    return stored == null ? input.deviceName : effectiveDeviceName(stored);
  }

  async touchLastSeen(userId: number, deviceId: string): Promise<void> {
    await this.repo.touchLastSeen(userId, deviceId);
  }

  /**
   * 重命名本人名下本地设备。重命名只改显示名（custom_name），不改 device_id，也不影响在用连接；
   * 成功后同步更新会话设备名快照，并通知在线注册表 / 客户端实时刷新显示。
   */
  async renameMine(
    userId: number,
    deviceId: string,
    rawName: unknown,
    currentDeviceId: string | null = null,
  ): Promise<MyLocalDeviceVo> {
    const row = await this.repo.findByUserAndDevice(userId, deviceId);
    if (row == null) {
      throw new BusinessException(ErrorCode.DEVICE_NOT_FOUND);
    }
    const deviceName = normalizeDeviceDisplayName(rawName);
    const affected = await this.repo.updateCustomName(userId, deviceId, deviceName);
    if ((affected ?? 0) === 0) {
      throw new BusinessException(ErrorCode.DEVICE_NOT_FOUND);
    }
    if (this.renameSync != null) {
      try {
        await this.renameSync.updateSessionSnapshots(userId, deviceId, deviceName);
      } catch (err) {
        // 重命名本身已落库；会话快照同步失败只记日志，避免把成功操作回滚成失败提示
        console.warn(`Failed to sync session device name userId=${userId} deviceId=${deviceId}: ${(err as Error).message}`);
      }
      this.renameSync.notifyRenamed?.(userId, deviceId, deviceName);
    }
    const updated = await this.repo.findByUserAndDevice(userId, deviceId);
    return this.toLocalVo(
      userId,
      updated ?? { ...row, customName: deviceName },
      currentDeviceId != null && currentDeviceId.trim() !== '' ? currentDeviceId.trim() : null,
    );
  }

  async listMine(userId: number, currentDeviceId?: string | null): Promise<MyDevicesVo> {
    const rows = await this.repo.listByUser(userId);
    const current = currentDeviceId != null && currentDeviceId.trim() !== '' ? currentDeviceId.trim() : null;
    const localDevices: MyLocalDeviceVo[] = rows.map((row) => this.toLocalVo(userId, row, current));
    localDevices.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return b.lastSeenAt.localeCompare(a.lastSeenAt);
    });
    return {
      localDevices,
      onlineClients: this.presence.listOnlineClients(userId),
    };
  }

  async removeMine(userId: number, deviceId: string): Promise<void> {
    const row = await this.repo.findByUserAndDevice(userId, deviceId);
    if (row == null) {
      throw new BusinessException(ErrorCode.DEVICE_NOT_FOUND);
    }
    if (this.presence.hasDeviceConnection(userId, deviceId)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '在线设备不能移除，请先退出该设备上的 Mao');
    }
    await this.repo.deleteByUserAndDevice(userId, deviceId);
  }

  async listDeviceWorkspaces(userId: number, deviceId: string): Promise<DeviceLocalWorkspaceVo[]> {
    const row = await this.repo.findByUserAndDevice(userId, deviceId);
    if (row == null) {
      throw new BusinessException(ErrorCode.DEVICE_NOT_FOUND);
    }
    const summaries = (await this.workspaces.listByDevice(userId, deviceId))
      .filter((item) => isWorkspaceCompatibleWithPlatform(item.workspace, row.platform));
    const defaultPath = row.defaultWorkspace != null && row.defaultWorkspace !== ''
      ? normalizeWorkspacePath(row.defaultWorkspace)
      : null;
    const items: DeviceLocalWorkspaceVo[] = summaries.map((item) => ({
      workspace: item.workspace,
      name: workspaceTailName(item.workspace),
      sessionCount: Number(item.sessionCount),
      isDefault: defaultPath != null && normalizeWorkspacePath(item.workspace) === defaultPath,
      isGit: item.isGit == null ? null : Number(item.isGit) === 1,
    }));
    if (defaultPath != null && !items.some((item) => normalizeWorkspacePath(item.workspace) === defaultPath)) {
      items.unshift({
        workspace: row.defaultWorkspace!,
        name: '默认目录',
        sessionCount: 0,
        isDefault: true,
        isGit: false,
      });
    }
    return items;
  }

  /**
   * 用户 HTTP 创建 LOCAL 主会话的校验（技术方案 2026-12-23 D13–D15）。
   * 无 targetDeviceId 的旧客户端保持惰性认领。
   * 本机豁免仅当 source 为 desktop/cli 且目标就是发起端本机；桌面给其他设备新建走远程校验。
   * 返回远程创建时应覆盖的环境快照；本机豁免 / 旧客户端返回 null（沿用请求体）。
   */
  async assertHttpLocalCreate(input: RemoteLocalCreateInput): Promise<RemoteLocalCreateSnapshot | null> {
    const workspace = typeof input.workspace === 'string' ? input.workspace.trim() : '';
    if (workspace.length > 512) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'workspace 长度不能超过 512');
    }
    if (input.targetDeviceId == null || input.targetDeviceId === '') {
      return null;
    }
    const source = input.source ?? '';
    if (source === 'desktop' || source === 'cli') {
      if (workspace === '' || !isAbsoluteLocalPath(workspace)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'LOCAL 工作区必须是绝对路径');
      }
      if (await this.isLocalDeviceCreateExemption(input, workspace)) {
        return null;
      }
    } else if (workspace === '' || !isAbsoluteLocalPath(workspace)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'LOCAL 工作区必须是绝对路径');
    }
    const row = await this.repo.findByUserAndDevice(input.userId, input.targetDeviceId!);
    if (row == null) {
      throw new BusinessException(ErrorCode.DEVICE_NOT_FOUND, '目标设备不存在或不属于当前用户');
    }
    if (!this.presence.canCreateLocal(input.userId, input.targetDeviceId!)) {
      throw new BusinessException(
        ErrorCode.PARAM_INVALID,
        '目标设备当前不能远程执行本地任务，请打开桌面客户端或运行 mao-agent local --serve',
      );
    }
    const allowed = await this.listDeviceWorkspaces(input.userId, input.targetDeviceId!);
    const wanted = normalizeWorkspacePath(workspace);
    const matched = allowed.find((item) => normalizeWorkspacePath(item.workspace) === wanted);
    if (matched == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '只能选择该设备已有的本地工作区或默认目录');
    }
    return {
      targetDeviceName: effectiveDeviceName(row),
      platform: row.platform,
      shell: row.shellPath,
      osVersion: row.osVersion,
      isGit: matched.sessionCount === 0 ? false : matched.isGit === true,
      workspace: matched.workspace,
    };
  }

  /**
   * D15：HTTP 看不到 JWT 对应哪台机器。新客户端上报 currentDeviceId；
   * 未上报时 CLI 仍视为本机新建，桌面仅在设备未登记或路径不在白名单时豁免。
   */
  private async isLocalDeviceCreateExemption(input: RemoteLocalCreateInput, workspace: string): Promise<boolean> {
    const current = input.currentDeviceId != null && input.currentDeviceId !== '' ? input.currentDeviceId : null;
    if (current != null) {
      return current === input.targetDeviceId;
    }
    if (input.source === 'cli') {
      return true;
    }
    const row = await this.repo.findByUserAndDevice(input.userId, input.targetDeviceId!);
    if (row == null) {
      return true;
    }
    const allowed = await this.listDeviceWorkspaces(input.userId, input.targetDeviceId!);
    const wanted = normalizeWorkspacePath(workspace);
    return !allowed.some((item) => normalizeWorkspacePath(item.workspace) === wanted);
  }

  private toLocalVo(userId: number, row: UserLocalDeviceRow, currentDeviceId: string | null): MyLocalDeviceVo {
    const online = this.presence.hasDeviceConnection(userId, row.deviceId);
    return {
      deviceId: row.deviceId,
      deviceName: effectiveDeviceName(row),
      platform: row.platform,
      online,
      lastClientType: asClientType(row.lastClientType),
      clientVersion: row.clientVersion,
      defaultWorkspace: row.defaultWorkspace,
      lastSeenAt: javaLocalDateTimeString(row.lastSeenAt) ?? String(row.lastSeenAt),
      current: currentDeviceId != null && currentDeviceId === row.deviceId,
      removable: !online,
      canCreateLocal: online && this.presence.canCreateLocal(userId, row.deviceId),
      executorClientType: online ? this.presence.getExecutorClientType(userId, row.deviceId) : null,
    };
  }
}

export function isOnlineClientType(value: string | null | undefined): value is OnlineClientType {
  return value != null && ONLINE_CLIENT_TYPES.has(value as OnlineClientType);
}
