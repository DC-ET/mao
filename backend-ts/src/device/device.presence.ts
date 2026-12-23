import type { MyOnlineClientVo } from '@mao/contracts';
import type { StreamingWsRegistry } from '../session/ws/streaming-ws-registry.js';
import {
  LOCAL_MULTI_SESSION_CAPABILITY,
  isOnlineClientType,
  type DevicePresence,
} from './device.service.js';

/** 用 WS 注册表现算设备在线态与远程新建资格（技术方案 2026-12-23 D13）。 */
export function registryDevicePresence(registry: StreamingWsRegistry): DevicePresence {
  return {
    hasDeviceConnection: (userId, deviceId) => registry.hasDeviceConnection(userId, deviceId),
    getExecutorClientType: (userId, deviceId) => {
      const socket = registry.getDeviceExecutorSocket(userId, deviceId);
      if (!socket) return null;
      const type = registry.getClientType(socket);
      return type === 'electron' || type === 'cli' ? type : null;
    },
    canCreateLocal: (userId, deviceId) => {
      const socket = registry.getDeviceExecutorSocket(userId, deviceId);
      if (!socket) return false;
      const type = registry.getClientType(socket);
      if (type === 'electron') return true;
      return type === 'cli' && registry.hasCapability(socket, LOCAL_MULTI_SESSION_CAPABILITY);
    },
    listOnlineClients: (userId) => {
      const clients: MyOnlineClientVo[] = [];
      for (const conn of registry.listConnections()) {
        if (conn.userId !== userId) continue;
        if (!isOnlineClientType(conn.clientType)) continue;
        clients.push({
          clientType: conn.clientType,
          clientVersion: conn.clientVersion,
          connectedAt: conn.connectedAt,
        });
      }
      return clients;
    },
  };
}
