import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expandHome } from '../app-utils.js';
import { loadConfig } from '../config/app-config.js';
import { createPool, Db, dbTimeoutsFromConfig } from '../db/db.js';
import {
  createDefaultUserAvatarFactory,
  defaultUserAvatarUrl,
  type DefaultUserAvatarFactory,
} from '../user/default-avatar.js';

export interface BackfillCandidate {
  id: number;
  username: string;
  displayName?: string | null;
}

export interface BackfillOptions {
  db: Pick<Db, 'query' | 'execute'>;
  uploadDir: string;
  dryRun: boolean;
  log?: (line: string) => void;
  /** 单测注入；缺省按 uploadDir 写真实 SVG 文件。 */
  createAvatar?: DefaultUserAvatarFactory;
}

export interface BackfillResult {
  total: number;
  updated: number;
  skipped: number;
  failed: number;
  dryRun: boolean;
}

const PREVIEW_LIMIT = 20;

/**
 * 给历史无头像用户补默认头像：只处理 deleted = 0 且 avatar_url 为 NULL / 空白串的账号。
 * 更新时再次校验 avatar_url 仍为空，避免覆盖脚本运行期间用户刚上传的头像。
 * --dry-run 只读库并打印计划，不写文件、不写库。
 */
export async function runBackfill(options: BackfillOptions): Promise<BackfillResult> {
  const { db, uploadDir, dryRun } = options;
  const log = options.log ?? ((line: string) => console.info(line));
  const candidates = await db.query<BackfillCandidate>(
    "SELECT id, username, display_name AS displayName FROM `user` WHERE deleted = 0 AND (avatar_url IS NULL OR TRIM(avatar_url) = '') ORDER BY id ASC",
  );
  log(`[backfill] 待补默认头像 ${candidates.length} 个用户`);
  for (const candidate of candidates.slice(0, PREVIEW_LIMIT)) {
    const displayName = (candidate.displayName ?? '').trim() || candidate.username;
    log(`  - #${candidate.id} ${candidate.username} (${displayName}) -> ${defaultUserAvatarUrl(candidate.username, candidate.displayName)}`);
  }
  if (candidates.length > PREVIEW_LIMIT) {
    log(`  ... 另有 ${candidates.length - PREVIEW_LIMIT} 个`);
  }
  if (dryRun) {
    log('[backfill] --dry-run：未写文件、未写库');
    return { total: candidates.length, updated: 0, skipped: 0, failed: 0, dryRun: true };
  }

  const createAvatar = options.createAvatar ?? createDefaultUserAvatarFactory(uploadDir);
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  for (const candidate of candidates) {
    const url = createAvatar(candidate.username, candidate.displayName);
    if (!url) {
      failed += 1;
      log(`[backfill] #${candidate.id} ${candidate.username} 生成默认头像失败，已跳过`);
      continue;
    }
    const result = await db.execute(
      "UPDATE `user` SET avatar_url = ? WHERE id = ? AND deleted = 0 AND (avatar_url IS NULL OR TRIM(avatar_url) = '')",
      [url, candidate.id],
    );
    if (Number(result.affectedRows ?? 0) > 0) {
      updated += 1;
    } else {
      skipped += 1;
    }
  }
  log(`[backfill] 完成：更新 ${updated}，跳过 ${skipped}（期间已有头像或已删除），失败 ${failed}`);
  return { total: candidates.length, updated, skipped, failed, dryRun: false };
}

export interface CliOptions {
  dryRun: boolean;
  help: boolean;
}

export const USAGE = [
  '用法：npm run backfill:default-user-avatar -- [--dry-run]',
  '',
  '  为 deleted=0 且 avatar_url 为 NULL / 空白的用户生成默认头像并写回。',
  '  --dry-run          只打印待补用户与计划地址，不写文件、不写库',
  '  --help, -h         打印本说明，不连接数据库',
].join('\n');

export function parseCliOptions(argv: string[]): CliOptions {
  const options: CliOptions = { dryRun: false, help: false };
  for (const arg of argv) {
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const inlineValue = eq >= 0 ? arg.slice(eq + 1) : null;
    if (name === '--help' || name === '-h') {
      if (inlineValue != null) throw new Error(`${name} 不接受取值`);
      options.help = true;
      continue;
    }
    if (name === '--dry-run') {
      if (inlineValue != null) throw new Error('--dry-run 不接受取值');
      options.dryRun = true;
      continue;
    }
    throw new Error(`未知参数：${arg}（支持 --dry-run / --help）`);
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseCliOptions(process.argv.slice(2));
  if (options.help) {
    console.info(USAGE);
    return;
  }
  const cfg = loadConfig();
  const db = new Db(createPool(cfg), dbTimeoutsFromConfig(cfg));
  try {
    const result = await runBackfill({
      db,
      uploadDir: resolve(expandHome(cfg.app.file.uploadDir)),
      dryRun: options.dryRun,
    });
    if (result.failed > 0) process.exitCode = 1;
  } finally {
    await db.close().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`[backfill] 失败：${(e as Error).message}`);
    process.exitCode = 1;
  });
}
