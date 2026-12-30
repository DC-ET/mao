'use strict';

/**
 * 把桌面端 Git 引擎同步到 agent-cli/vendor（技术方案 2026-12-30 CLI 执行端 §4.2.2）。
 * 与 sync:shell 的 `cp` 不同，这里用 Node fs 拷贝，Windows / macOS / Linux 都能跑。
 * 同步产物入库提交（发布不依赖同步步骤）；源缺失即退出非 0，避免静默留下旧副本。
 */

const { copyFileSync, existsSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');

const SRC_DIR = join(__dirname, '..', '..', 'desktop', 'electron');
const DEST_DIR = join(__dirname, '..', 'vendor');
const FILES = ['gitStatus.cjs', 'gitOperations.cjs', 'gitStatus.test.cjs', 'gitOperations.test.cjs'];

function main() {
  if (!existsSync(DEST_DIR)) mkdirSync(DEST_DIR, { recursive: true });
  for (const file of FILES) {
    const src = join(SRC_DIR, file);
    if (!existsSync(src)) {
      console.error(`[sync-git] 源文件缺失: ${src}`);
      process.exit(1);
    }
    copyFileSync(src, join(DEST_DIR, file));
    console.log(`[sync-git] ${file}`);
  }
}

main();
