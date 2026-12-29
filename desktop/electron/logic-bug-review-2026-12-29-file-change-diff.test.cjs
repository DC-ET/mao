'use strict';

// 2026-12-29 逻辑 BUG 评审复现锚点（desktop/electron/fileChangeDiff.cjs）
// 见 docs/code-review/2026-12-29-verified-logic-bugs.md BUG-1。
// PATCH 模式下“插入行”（newChanged > oldChanged）时，sharedTailStart 误用新文件坐标
// 索引 oldLines，尾部上下文被跳过，hunk 头计数与正文不符，补丁无法被 git apply 使用。
// 已修复并转正为普通回归用例（后端/agent-cli 同族实现用了相同的 oldSuffix + 1 口径）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFileChangeDiff } = require('./fileChangeDiff.cjs');

function parseHunkCounts(patchContent) {
  const lines = patchContent.split('\n');
  const hunkStart = lines.findIndex((line) => line.startsWith('@@ '));
  assert.ok(hunkStart >= 0, 'patch 应包含 hunk 头');
  const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/.exec(lines[hunkStart]);
  assert.ok(match, `hunk 头格式异常: ${lines[hunkStart]}`);
  let oldBodyCount = 0;
  let newBodyCount = 0;
  for (let i = hunkStart + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === '') continue;
    if (line.startsWith(' ')) {
      oldBodyCount += 1;
      newBodyCount += 1;
    } else if (line.startsWith('-')) {
      oldBodyCount += 1;
    } else if (line.startsWith('+')) {
      newBodyCount += 1;
    }
  }
  return {
    oldCount: Number(match[2]),
    newCount: Number(match[4]),
    oldBodyCount,
    newBodyCount,
  };
}

test('PATCH 插入变更：hunk 计数须与正文一致，且保留尾部 3 行上下文', () => {
  const lines = Array.from({ length: 60000 }, (_, i) => `line${i + 1}`);
  const before = lines.join('\n');
  const after = [...lines.slice(0, 30000), 'NEW1', 'NEW2', ...lines.slice(30000)].join('\n');

  const diff = buildFileChangeDiff('big.txt', before, after);
  assert.equal(diff.diff_mode, 'PATCH');

  const counts = parseHunkCounts(diff.patch_content);
  assert.equal(counts.oldCount, counts.oldBodyCount, `hunk 旧行计数 ${counts.oldCount} 与正文 ${counts.oldBodyCount} 不符`);
  assert.equal(counts.newCount, counts.newBodyCount, `hunk 新行计数 ${counts.newCount} 与正文 ${counts.newBodyCount} 不符`);

  // 变更点前（line30001）后的 3 行上下文应完整保留：line30001 / line30002 / line30003。
  assert.ok(diff.patch_content.includes(' line30001\n'), '缺少尾部上下文 line30001');
  assert.ok(diff.patch_content.includes(' line30002\n'), '缺少尾部上下文 line30002');
  assert.ok(diff.patch_content.includes(' line30003\n'), '缺少尾部上下文 line30003');
});

test('对照：同规模 PATCH 替换形态仍产出计数一致的 hunk', () => {
  const lines = Array.from({ length: 60000 }, (_, i) => `line${i + 1}`);
  const before = lines.join('\n');
  const after = [...lines.slice(0, 30000), 'line30001-changed', ...lines.slice(30001)].join('\n');

  const diff = buildFileChangeDiff('big.txt', before, after);
  assert.equal(diff.diff_mode, 'PATCH');
  const counts = parseHunkCounts(diff.patch_content);
  assert.equal(counts.oldCount, counts.oldBodyCount);
  assert.equal(counts.newCount, counts.newBodyCount);
});
