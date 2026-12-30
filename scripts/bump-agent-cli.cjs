#!/usr/bin/env node
'use strict';

/**
 * mao-agent 版本号提升（发版前跑，配合 scripts/check-agent-cli-version.cjs 的 CI 护栏）。
 *
 * 用法：
 *   node scripts/bump-agent-cli.cjs [patch|minor|major]   # 默认 minor（0.x 下带用户可见变更一律 minor）
 *   node scripts/bump-agent-cli.cjs --set 0.3.0
 *   可选 --dry-run 只打印不写盘；--root DIR 指定仓库根（测试用）
 *
 * 同步写 agent-cli/package.json 与 agent-cli/package-lock.json（根 version 与 packages[""].version）：
 * `mao-agent --version`、auth 帧 clientVersion、`mao-agent update --check` 与后台在线设备版本都读它，
 * 不升版本会导致 update --check 永远「已是最新」。
 */

const fs = require('node:fs');
const path = require('node:path');

function parseArgs(argv) {
  const opts = { bump: null, set: null, dryRun: false, root: path.resolve(__dirname, '..') };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--set') opts.set = argv[++i];
    else if (arg === '--root') opts.root = path.resolve(argv[++i] || '');
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (!opts.bump && ['patch', 'minor', 'major'].includes(arg)) opts.bump = arg;
    else throw new Error(`未知参数: ${arg}`);
  }
  if (opts.help) return opts;
  if (opts.set != null) {
    if (!/^\d+\.\d+\.\d+$/.test(opts.set)) throw new Error('--set 需要 X.Y.Z');
    return opts;
  }
  opts.bump = opts.bump || 'minor';
  return opts;
}

function bumpVersion(version, kind) {
  const [major, minor, patch] = version.split('.').map(Number);
  if (![major, minor, patch].every((n) => Number.isInteger(n))) {
    throw new Error(`当前版本号不是 X.Y.Z: ${version}`);
  }
  if (kind === 'major') return `${major + 1}.0.0`;
  if (kind === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, data) {
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node scripts/bump-agent-cli.cjs [patch|minor|major] [--set X.Y.Z] [--dry-run] [--root DIR]');
    return;
  }
  const pkgPath = path.join(opts.root, 'agent-cli', 'package.json');
  const lockPath = path.join(opts.root, 'agent-cli', 'package-lock.json');
  const pkg = readJson(pkgPath);
  const lock = readJson(lockPath);
  const current = pkg.version;
  if (typeof current !== 'string' || !/^\d+\.\d+\.\d+$/.test(current)) {
    throw new Error(`agent-cli/package.json 版本号非法: ${current}`);
  }
  const lockRoot = lock.version;
  const lockSelf = lock.packages && lock.packages[''] && lock.packages[''].version;
  if (lockRoot !== current || lockSelf !== current) {
    throw new Error(
      `agent-cli/package-lock.json 版本（root=${lockRoot}, packages[""]=${lockSelf}）与 package.json（${current}）不一致，请先修好再 bump`,
    );
  }
  const next = opts.set != null ? opts.set : bumpVersion(current, opts.bump);
  if (next === current) throw new Error(`版本号未变化: ${current}`);
  if (opts.dryRun) {
    console.log(`[dry-run] mao-agent ${current} → ${next}（agent-cli/package.json + package-lock.json）`);
    return;
  }
  pkg.version = next;
  lock.version = next;
  lock.packages[''].version = next;
  writeJson(pkgPath, pkg);
  writeJson(lockPath, lock);
  console.log(`mao-agent ${current} → ${next}（agent-cli/package.json + package-lock.json）`);
}

try {
  main();
} catch (err) {
  console.error(err.message || err);
  process.exit(1);
}
