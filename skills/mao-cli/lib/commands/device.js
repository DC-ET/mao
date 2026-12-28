'use strict';

const { createCliError, optionalString, requireString, hasHelp } = require('../args');
const { request } = require('../http');
const { outputResult } = require('../output');

const HELP = `用法:
  mao device list [--current-device-id <id>]
  mao device rename <deviceId> --name <新名称> [--current-device-id <id>]
  mao device workspaces <deviceId>

说明:
  list        本人本地设备清单与当前在线的其他端
  rename      重命名本地设备（只改显示名，1～64 字）
  workspaces  指定设备的本地工作区与默认目录

选项:
  --current-device-id <id>  发起请求的本机设备 ID，用于计算返回中的 current 标记（可选）

示例:
  mao device list
  mao device rename 3f2a... --name '办公 Mac'
  mao device workspaces 3f2a...
`;

function requirePositionalDeviceId(rest) {
  const raw = Array.isArray(rest) && rest.length > 0 ? String(rest[0]).trim() : '';
  if (!raw) {
    throw createCliError('缺少必填参数 <deviceId>');
  }
  return raw;
}

async function handle(ctx) {
  const { subcommand, rest, flags, globals } = ctx;
  if (!subcommand || hasHelp(flags)) {
    process.stdout.write(HELP);
    return;
  }

  const common = {
    baseUrl: globals.baseUrl,
    token: globals.token,
    timeoutMs: globals.timeoutMs,
  };

  switch (subcommand) {
    case 'list': {
      const currentDeviceId = optionalString(flags, 'current-device-id');
      const result = await request({
        ...common,
        method: 'GET',
        path: '/users/me/devices',
        query: {
          deviceId: currentDeviceId,
        },
      });
      outputResult(result, globals);
      return;
    }
    case 'rename': {
      const deviceId = requirePositionalDeviceId(rest);
      const name = requireString(flags, 'name', '新名称');
      const currentDeviceId = optionalString(flags, 'current-device-id');
      const result = await request({
        ...common,
        method: 'PATCH',
        path: `/users/me/devices/${encodeURIComponent(deviceId)}`,
        query: {
          deviceId: currentDeviceId,
        },
        body: {
          deviceName: name,
        },
      });
      outputResult(result, globals);
      return;
    }
    case 'workspaces': {
      const deviceId = requirePositionalDeviceId(rest);
      const result = await request({
        ...common,
        method: 'GET',
        path: `/users/me/devices/${encodeURIComponent(deviceId)}/local-workspaces`,
      });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 device 子命令: ${subcommand}\n${HELP}`);
  }
}

module.exports = { handle, HELP };
