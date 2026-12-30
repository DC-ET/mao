#!/usr/bin/env node
'use strict';

/**
 * mao-agent 版本号护栏（CI 跑，配合 scripts/bump-agent-cli.cjs）。
 *
 * 规则（见 AGENTS.md「CHANGELOG」与 docs/agents/agent-cli-version.md）：
 * 1. agent-cli/package.json 与 package-lock.json（根 / packages[""]）三处版本一致；
 * 2. changelog/unreleased/ 里存在 `### 终端 CLI（mao-agent）` 条目（有未发布的 CLI 用户可见变更）时，
 *    agent-cli 版本号必须**高于**最近一个 git tag 里的 agent-cli 版本——
 *    否则 `mao-agent update --check` 永远显示「已是最新」，发版前须先跑 `node scripts/bump-agent-cli.cjs`。
 *
 * 无 tag / 浅克隆读不到 tag 时只告警不拦（本地开发不阻塞）；CI 需 fetch-depth: 0。
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI_SECTION = '### 终端 CLI（mao-agent）';

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

/** 未发布碎片里是否有 mao-agent 小节且带条目（`- ` 开头）。 */
function hasUnreleasedCliFragment() {
  const dir = path.join(ROOT, 'changelog', 'unreleased');
  if (!fs.existsSync(dir)) return false;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.md') || name.toLowerCase() === 'readme.md') continue;
    if (name.startsWith('.') || name.startsWith('_')) continue;
    const lines = fs.readFileSync(path.join(dir, name), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    let inSection = false;
    for (const raw of lines) {
      const line = raw.trim();
      if (/^###\s+/.test(line)) {
        inSection = line === CLI_SECTION;
        continue;
      }
      if (inSection && line.startsWith('- ')) return true;
    }
  }
  return false;
}

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function latestTag() {
  try {
    return git(['describe', '--tags', '--abbrev=0']);
  } catch {
    return null;
  }
}

function tagCliVersion(tag) {
  try {
    return JSON.parse(git(['show', `${tag}:agent-cli/package.json`])).version || null;
  } catch {
    return null;
  }
}

function main() {
  const pkg = readJson(path.join(ROOT, 'agent-cli', 'package.json'));
  const lock = readJson(path.join(ROOT, 'agent-cli', 'package-lock.json'));
  const current = pkg.version;
  const lockRoot = lock.version;
  const lockSelf = lock.packages && lock.packages[''] && lock.packages[''].version;
  if (lockRoot !== current || lockSelf !== current) {
    console.error(
      `[agent-cli-version] package-lock.json 版本（root=${lockRoot}, packages[""]=${lockSelf}）与 package.json（${current}）不一致；请跑 node scripts/bump-agent-cli.cjs`,
    );
    process.exit(1);
  }

  if (!hasUnreleasedCliFragment()) {
    console.log(`[agent-cli-version] OK：当前 ${current}，无待发布的 mao-agent 碎片`);
    return;
  }

  const tag = latestTag();
  const published = tag ? tagCliVersion(tag) : null;
  if (!tag || !published) {
    console.warn(`[agent-cli-version] 读不到最近 tag 的 agent-cli 版本（tag=${tag}），跳过 bump 校验`);
    return;
  }
  if (compareVersions(current, published) <= 0) {
    console.error(
      `[agent-cli-version] changelog/unreleased 有「${CLI_SECTION.replace('### ', '')}」条目，但版本号仍是 ${current}（最近 tag ${tag} 为 ${published}）。\n` +
        '  版本不变会让 `mao-agent update --check` 永远显示「已是最新」。请先跑：node scripts/bump-agent-cli.cjs（默认 minor）并提交。',
    );
    process.exit(1);
  }
  console.log(`[agent-cli-version] OK：当前 ${current} > 最近 tag ${tag} 的 ${published}（有未发布 CLI 碎片，已 bump）`);
}

main();
