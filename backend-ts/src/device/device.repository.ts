import type { Db } from '../db/db.js';
import { nowSql } from '../common/datetime.js';

export interface UserLocalDeviceRow {
  id: number;
  userId: number;
  deviceId: string;
  deviceName: string;
  customName: string | null;
  platform: string;
  clientVersion: string | null;
  lastClientType: string;
  defaultWorkspace: string | null;
  shellPath: string | null;
  osVersion: string | null;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeviceUpsertInput {
  userId: number;
  deviceId: string;
  deviceName: string;
  platform: string;
  clientVersion: string | null;
  lastClientType: 'electron' | 'cli';
  defaultWorkspace: string | null;
  shellPath: string | null;
  osVersion: string | null;
}

export class DeviceRepository {
  constructor(private readonly db: Db) {}

  listByUser(userId: number): Promise<UserLocalDeviceRow[]> {
    return this.db.query<UserLocalDeviceRow>(
      'SELECT * FROM `user_local_device` WHERE user_id = ? ORDER BY last_seen_at DESC, id DESC',
      [userId],
    );
  }

  findByUserAndDevice(userId: number, deviceId: string): Promise<UserLocalDeviceRow | null> {
    return this.db.queryOne<UserLocalDeviceRow>(
      'SELECT * FROM `user_local_device` WHERE user_id = ? AND device_id = ?',
      [userId, deviceId],
    );
  }

  async upsert(input: DeviceUpsertInput): Promise<void> {
    const now = nowSql();
    await this.db.execute(
      `INSERT INTO \`user_local_device\`
        (user_id, device_id, device_name, platform, client_version, last_client_type,
         default_workspace, shell_path, os_version, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         device_name = VALUES(device_name),
         platform = VALUES(platform),
         client_version = VALUES(client_version),
         last_client_type = VALUES(last_client_type),
         default_workspace = COALESCE(VALUES(default_workspace), default_workspace),
         shell_path = COALESCE(VALUES(shell_path), shell_path),
         os_version = COALESCE(VALUES(os_version), os_version),
         last_seen_at = VALUES(last_seen_at)`,
      [
        input.userId, input.deviceId, input.deviceName, input.platform, input.clientVersion,
        input.lastClientType, input.defaultWorkspace, input.shellPath, input.osVersion, now,
      ],
    );
  }

  /** 写入用户自定义显示名；device_name（hostname）保持设备自报值，不被覆盖。 */
  async updateCustomName(userId: number, deviceId: string, customName: string): Promise<number> {
    const result = await this.db.execute(
      'UPDATE `user_local_device` SET custom_name = ? WHERE user_id = ? AND device_id = ?',
      [customName, userId, deviceId],
    );
    return result.affectedRows ?? 0;
  }

  async touchLastSeen(userId: number, deviceId: string): Promise<void> {
    await this.db.execute(
      'UPDATE `user_local_device` SET last_seen_at = ? WHERE user_id = ? AND device_id = ?',
      [nowSql(), userId, deviceId],
    );
  }

  async deleteByUserAndDevice(userId: number, deviceId: string): Promise<number> {
    const result = await this.db.execute(
      'DELETE FROM `user_local_device` WHERE user_id = ? AND device_id = ?',
      [userId, deviceId],
    );
    return result.affectedRows ?? 0;
  }
}
