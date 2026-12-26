import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 2026-12-26 逻辑 BUG 评审回归用例（docs/code-review/2026-12-26-verified-logic-bugs.md BUG-3）：
 * android/build-apk.sh 曾把 changelog 未转义地插进 JSON 字符串（`"changelog": "$CHANGELOG"`），
 * OTA 文案含 ASCII 双引号 / 反斜杠即产出非法 JSON：安卓端 useVersionCheck.checkAndroidUpdate
 * 的 resp.json() 抛错（OTA 检查恒 error），后端 release.service.parseManifest 也解析失败。
 * 现已改用 node JSON.stringify 生成清单，本用例锁定该回归。
 *
 * 复现方式：从 build-apk.sh 原样抽出「CHANGELOG 提取 + 清单生成」块，在临时目录
 * 执行（RELEASES_DIR 指向临时目录，不构建 APK、不碰 /opt/mao-data），CHANGELOG 文本由
 * 桩脚本从文件注入。
 *
 * 放在 backend-ts 套件的原因：CI 跑 backend-ts build+test，android/ 目录没有测试工程。
 */

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BUILD_APK_SH = path.join(REPO_ROOT, 'android', 'build-apk.sh');

/** 从脚本里按内容定位（不依赖行号）抽出 CHANGELOG 提取 + 清单生成块 */
function extractManifestBlock(script: string): string {
  const lines = script.split('\n');
  const start = lines.findIndex((line) => line.includes('CHANGELOG=$("$CHANGELOG_EXTRACT" apk-ota-text'));
  if (start < 0) throw new Error('未能定位 CHANGELOG 提取行');
  const end = lines.findIndex((line, i) => i > start && line.trim() === "'");
  if (end < 0) throw new Error('未能定位清单生成结束行');
  return lines.slice(start, end + 1).join('\n');
}

/** 在临时目录里按 build-apk.sh 原样逻辑生成 android-latest.json，返回文件文本 */
function runManifestGeneration(changelogText: string): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-review-buildapk-'));
  try {
    const releasesDir = path.join(tmp, 'releases');
    fs.mkdirSync(releasesDir, { recursive: true });
    // changelog 文本经文件注入，桩脚本只 cat，避免文本本身被 shell 二次解释
    const textFile = path.join(tmp, 'ota-text.txt');
    fs.writeFileSync(textFile, changelogText, 'utf8');
    const fakeExtract = path.join(tmp, 'fake-changelog-extract.sh');
    fs.writeFileSync(fakeExtract, '#!/bin/bash\ncat "$CHANGELOG_TEXT_FILE"\n', 'utf8');
    fs.chmodSync(fakeExtract, 0o755);
    const gen = path.join(tmp, 'gen-manifest.sh');
    fs.writeFileSync(gen, extractManifestBlock(fs.readFileSync(BUILD_APK_SH, 'utf8')), 'utf8');
    execFileSync('bash', [gen], {
      cwd: tmp,
      env: {
        ...process.env,
        CHANGELOG_EXTRACT: fakeExtract,
        CHANGELOG_TEXT_FILE: textFile,
        CHANGELOG_FILE: path.join(tmp, 'unused-changelog.md'),
        RELEASES_DIR: releasesDir,
        VERSION_NAME: '9.9.9',
        VERSION_CODE: '9999',
        APK_NAME: 'mao-android-9.9.9-9999.apk',
        PUBLIC_BASE_URL: 'https://mao.example.com',
      },
      stdio: 'pipe',
    });
    return fs.readFileSync(path.join(releasesDir, 'android-latest.json'), 'utf8');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Windows 开发机没有 bash；本锚点只在 macOS / Linux（CI）执行。
const runOnThisPlatform = process.platform === 'win32' ? it.skip : it;

describe('build-apk.sh 生成 android-latest.json（回归用例）', () => {
  runOnThisPlatform('不含引号 / 反斜杠的 changelog 产出合法 JSON', () => {
    const text = runManifestGeneration('修复若干问题；优化体验。');
    const manifest = JSON.parse(text) as { changelog: string };
    expect(manifest.changelog).toBe('修复若干问题；优化体验。');
  });

  runOnThisPlatform('changelog 含 ASCII 双引号 / 反斜杠时也必须产出合法 JSON', () => {
    const raw = '按钮组改为 role="group" + aria-label="执行位置"，路径写作 C:\\path';
    const text = runManifestGeneration(raw);
    const manifest = JSON.parse(text) as { changelog: string };
    expect(manifest.changelog).toBe(raw);
  });
});
