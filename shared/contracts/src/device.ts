/**
 * 用户端本地设备清单契约（技术方案 2026-12-23）。
 * 消费方：backend-ts device 域、desktop 设置页与新建 LOCAL 选择器。
 */

/** 本地执行端最后一次登记的客户端类型。 */
export type LocalDeviceClientType = 'electron' | 'cli';

/** 不落库、仅当前在线的其他端类型。 */
export type OnlineClientType = 'browser' | 'android' | 'embed';

export interface MyLocalDeviceVo {
  deviceId: string;
  /** 显示名：用户重命名过的优先，否则为设备自报名称（hostname）。 */
  deviceName: string;
  platform: string;
  online: boolean;
  lastClientType: LocalDeviceClientType;
  clientVersion: string | null;
  defaultWorkspace: string | null;
  lastSeenAt: string;
  /** 查询参数 deviceId 与本行相同。 */
  current: boolean;
  /** 仅 offline 为 true。 */
  removable: boolean;
  /** 在线且当前执行连接能服务多会话（Electron 或声明了 local_multi_session 的 daemon）。 */
  canCreateLocal: boolean;
  executorClientType: LocalDeviceClientType | null;
}

export interface MyOnlineClientVo {
  clientType: OnlineClientType;
  clientVersion: string | null;
  connectedAt: number;
}

export interface MyDevicesVo {
  localDevices: MyLocalDeviceVo[];
  onlineClients: MyOnlineClientVo[];
}

export interface DeviceLocalWorkspaceVo {
  workspace: string;
  name: string;
  sessionCount: number;
  isDefault: boolean;
  isGit: boolean | null;
}
