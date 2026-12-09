import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CliError } from './exit-codes';

/** 读取自身 package.json 版本；安装目录损坏时抛 CliError，不伪造 0.0.0（OD-28）。 */
export function getCliVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version?: string };
    if (pkg.version) return pkg.version;
  } catch {
    // fallthrough → 抛错
  }
  throw new CliError('无法读取 mao-agent 自身版本号（安装目录缺少可读的 package.json 或 version 字段）');
}

/** 协议元数据场景（MCP clientInfo 等）：读不到回退 '0.0.0'，不因元数据让连接初始化失败。 */
export function getCliVersionSafe(): string {
  try {
    return getCliVersion();
  } catch {
    return '0.0.0';
  }
}
