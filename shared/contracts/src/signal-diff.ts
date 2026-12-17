/**
 * 信号哨兵轮询记录的纯函数差异对比工具（桌面端与管理后台共用，无 DOM / 框架依赖）。
 *
 * 后端落库的 oldValueSnippet / newValueSnippet 单侧最多 500 字（可能带 `…（已截断）` 后缀）。
 * 本模块提供：
 * - 截断标记识别与剥离（UI 用独立徽标呈现，不污染对比文本）；
 * - 合法 JSON 双端自动格式化（仅双端均可解析且未截断时美化，避免虚假 diff）；
 * - 行级 LCS + 相邻变更行行内高亮分片；
 * - 连续未变行折叠，以及单行变动摘要提取。
 */

const TRUNCATION_SUFFIXES = ['…（已截断）', '...（已截断）'] as const;
const MAX_LINE_LCS_CELLS = 50_000;
const MAX_INLINE_LCS_CELLS = 20_000;
const COMPACT_VALUE_MAX_LEN = 64;

export interface StrippedSnippet {
  text: string;
  truncated: boolean;
  isEmpty: boolean;
}

export interface DiffInlineSegment {
  type: 'equal' | 'add' | 'del';
  text: string;
}

export interface DiffLine {
  type: 'equal' | 'add' | 'del';
  oldLineNo: number | null;
  newLineNo: number | null;
  text: string;
  /** 配对变更行的行内高亮分片：del 行仅含 equal/del，add 行仅含 equal/add。 */
  segments?: DiffInlineSegment[];
}

export type CollapsedDiffEntry =
  | { kind: 'line'; line: DiffLine }
  | { kind: 'fold'; id: number; hiddenCount: number; lines: DiffLine[] };

export interface SignalDiffResult {
  lines: DiffLine[];
  collapsed: CollapsedDiffEntry[];
  oldDisplayText: string;
  newDisplayText: string;
  oldTruncated: boolean;
  newTruncated: boolean;
  isPrettyJson: boolean;
  /** 是否适合以紧凑的横向 `旧值 → 新值` 胶囊展示（短单行值）。 */
  isCompactValue: boolean;
  addedCount: number;
  removedCount: number;
  unchangedCount: number;
  /** 一句话变动摘要，用于折叠行或哨兵卡片「上次变化」预览。 */
  summaryText: string;
}

/** 识别并剥离后端 `truncateSnippet` 附加的截断后缀。 */
export function stripSignalTruncation(raw: string | null | undefined): StrippedSnippet {
  if (raw == null) {
    return { text: '', truncated: false, isEmpty: true };
  }
  const normalized = raw.replace(/\r\n/g, '\n');
  for (const suffix of TRUNCATION_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      return {
        text: normalized.slice(0, normalized.length - suffix.length),
        truncated: true,
        isEmpty: false,
      };
    }
  }
  return { text: normalized, truncated: false, isEmpty: false };
}

function tryParseJsonStructure(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (trimmed.length < 2) return undefined;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (!((first === '{' && last === '}') || (first === '[' && last === ']'))) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** 尝试将完整 JSON 对象/数组美化展示；非 JSON 或被截断的不完整 JSON 原样返回。 */
export function tryPrettySignalJson(text: string, truncated: boolean): { text: string; pretty: boolean } {
  if (truncated) return { text, pretty: false };
  const parsed = tryParseJsonStructure(text);
  if (parsed === undefined) return { text, pretty: false };
  return { text: JSON.stringify(parsed, null, 2), pretty: true };
}

/** 按语义词元切分（英文/数字词、空白串、其余单个 Unicode 字符），用于行内高亮 diff。 */
function tokenizeInline(text: string): string[] {
  const tokens: string[] = [];
  const regex = /[A-Za-z0-9_]+|[ \t]+|./gu;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    tokens.push(match[0]);
  }
  return tokens;
}

function mergeSegments(segments: DiffInlineSegment[]): DiffInlineSegment[] {
  const merged: DiffInlineSegment[] = [];
  for (const seg of segments) {
    if (!seg.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.type === seg.type) {
      prev.text += seg.text;
    } else {
      merged.push({ type: seg.type, text: seg.text });
    }
  }
  return merged;
}

/** 计算两行文本的行内高亮分片，分别返回旧行（equal/del）与新行（equal/add）的分片。 */
export function computeInlineDiffPair(
  oldLine: string,
  newLine: string,
): { oldSegments: DiffInlineSegment[]; newSegments: DiffInlineSegment[] } {
  if (oldLine === newLine) {
    const eq: DiffInlineSegment[] = oldLine ? [{ type: 'equal', text: oldLine }] : [];
    return { oldSegments: eq, newSegments: eq };
  }

  const oldChars = Array.from(oldLine);
  const newChars = Array.from(newLine);
  const minLen = Math.min(oldChars.length, newChars.length);

  let prefixLen = 0;
  while (prefixLen < minLen && oldChars[prefixLen] === newChars[prefixLen]) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldChars[oldChars.length - 1 - suffixLen] === newChars[newChars.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const prefix = oldChars.slice(0, prefixLen).join('');
  const suffix = suffixLen > 0 ? oldChars.slice(oldChars.length - suffixLen).join('') : '';
  const oldMid = oldChars.slice(prefixLen, oldChars.length - suffixLen).join('');
  const newMid = newChars.slice(prefixLen, newChars.length - suffixLen).join('');

  const oldSegs: DiffInlineSegment[] = [];
  const newSegs: DiffInlineSegment[] = [];
  if (prefix) {
    oldSegs.push({ type: 'equal', text: prefix });
    newSegs.push({ type: 'equal', text: prefix });
  }

  if (!oldMid || !newMid) {
    if (oldMid) oldSegs.push({ type: 'del', text: oldMid });
    if (newMid) newSegs.push({ type: 'add', text: newMid });
  } else {
    const a = tokenizeInline(oldMid);
    const b = tokenizeInline(newMid);
    if (a.length * b.length <= MAX_INLINE_LCS_CELLS) {
      const m = a.length;
      const n = b.length;
      const dp = new Int32Array((m + 1) * (n + 1));
      const stride = n + 1;
      for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
          if (a[i] === b[j]) {
            dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
          } else {
            const down = dp[(i + 1) * stride + j];
            const right = dp[i * stride + (j + 1)];
            dp[i * stride + j] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (a[i] === b[j]) {
          oldSegs.push({ type: 'equal', text: a[i] });
          newSegs.push({ type: 'equal', text: b[j] });
          i++;
          j++;
        } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
          oldSegs.push({ type: 'del', text: a[i] });
          i++;
        } else {
          newSegs.push({ type: 'add', text: b[j] });
          j++;
        }
      }
      while (i < m) {
        oldSegs.push({ type: 'del', text: a[i++] });
      }
      while (j < n) {
        newSegs.push({ type: 'add', text: b[j++] });
      }
    } else {
      oldSegs.push({ type: 'del', text: oldMid });
      newSegs.push({ type: 'add', text: newMid });
    }
  }

  if (suffix) {
    oldSegs.push({ type: 'equal', text: suffix });
    newSegs.push({ type: 'equal', text: suffix });
  }

  return {
    oldSegments: mergeSegments(oldSegs),
    newSegments: mergeSegments(newSegs),
  };
}

function splitLines(text: string, isEmpty: boolean): string[] {
  if (isEmpty) return [];
  return text.split('\n');
}

function computeRawLineDiff(oldLines: string[], newLines: string[]): DiffLine[] {
  const m = oldLines.length;
  const n = newLines.length;

  if (m === 0 && n === 0) return [];
  if (m === 0) {
    return newLines.map((text, idx) => ({ type: 'add', oldLineNo: null, newLineNo: idx + 1, text }));
  }
  if (n === 0) {
    return oldLines.map((text, idx) => ({ type: 'del', oldLineNo: idx + 1, newLineNo: null, text }));
  }

  // 先剥离共同前后缀行，缩小 DP 矩阵
  let start = 0;
  const minLen = Math.min(m, n);
  while (start < minLen && oldLines[start] === newLines[start]) {
    start++;
  }
  let end = 0;
  while (end < minLen - start && oldLines[m - 1 - end] === newLines[n - 1 - end]) {
    end++;
  }

  const out: DiffLine[] = [];
  for (let idx = 0; idx < start; idx++) {
    out.push({ type: 'equal', oldLineNo: idx + 1, newLineNo: idx + 1, text: oldLines[idx] });
  }

  const oldMid = oldLines.slice(start, m - end);
  const newMid = newLines.slice(start, n - end);
  const mm = oldMid.length;
  const nn = newMid.length;

  if (mm > 0 && nn > 0 && mm * nn <= MAX_LINE_LCS_CELLS) {
    const dp = new Int32Array((mm + 1) * (nn + 1));
    const stride = nn + 1;
    for (let i = mm - 1; i >= 0; i--) {
      for (let j = nn - 1; j >= 0; j--) {
        if (oldMid[i] === newMid[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < mm && j < nn) {
      if (oldMid[i] === newMid[j]) {
        out.push({
          type: 'equal',
          oldLineNo: start + i + 1,
          newLineNo: start + j + 1,
          text: oldMid[i],
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        out.push({ type: 'del', oldLineNo: start + i + 1, newLineNo: null, text: oldMid[i] });
        i++;
      } else {
        out.push({ type: 'add', oldLineNo: null, newLineNo: start + j + 1, text: newMid[j] });
        j++;
      }
    }
    while (i < mm) {
      out.push({ type: 'del', oldLineNo: start + i + 1, newLineNo: null, text: oldMid[i++] });
    }
    while (j < nn) {
      out.push({ type: 'add', oldLineNo: null, newLineNo: start + j + 1, text: newMid[j++] });
    }
  } else {
    for (let i = 0; i < mm; i++) {
      out.push({ type: 'del', oldLineNo: start + i + 1, newLineNo: null, text: oldMid[i] });
    }
    for (let j = 0; j < nn; j++) {
      out.push({ type: 'add', oldLineNo: null, newLineNo: start + j + 1, text: newMid[j] });
    }
  }

  for (let idx = 0; idx < end; idx++) {
    const oldIdx = m - end + idx;
    const newIdx = n - end + idx;
    out.push({ type: 'equal', oldLineNo: oldIdx + 1, newLineNo: newIdx + 1, text: oldLines[oldIdx] });
  }

  return out;
}

/** 为相邻的 del 块与 add 块配对计算行内高亮分片，让局部改动一目了然。 */
function attachInlineHighlights(lines: DiffLine[]): void {
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type !== 'del') {
      i++;
      continue;
    }
    const delStart = i;
    while (i < lines.length && lines[i].type === 'del') i++;
    const delEnd = i;
    const addStart = i;
    while (i < lines.length && lines[i].type === 'add') i++;
    const addEnd = i;

    const pairCount = Math.min(delEnd - delStart, addEnd - addStart);
    for (let k = 0; k < pairCount; k++) {
      const delLine = lines[delStart + k];
      const addLine = lines[addStart + k];
      const { oldSegments, newSegments } = computeInlineDiffPair(delLine.text, addLine.text);
      delLine.segments = oldSegments;
      addLine.segments = newSegments;
    }
  }
}

/** 将过长的连续未变行折叠（仅在存在变更行时折叠，前后保留 contextLines 行上下文）。 */
export function collapseDiffLines(lines: DiffLine[], contextLines = 1): CollapsedDiffEntry[] {
  const hasChange = lines.some((l) => l.type !== 'equal');
  if (!hasChange) {
    return lines.map((line) => ({ kind: 'line', line }));
  }

  const entries: CollapsedDiffEntry[] = [];
  let foldId = 0;
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type !== 'equal') {
      entries.push({ kind: 'line', line: lines[i] });
      i++;
      continue;
    }
    const start = i;
    while (i < lines.length && lines[i].type === 'equal') i++;
    const run = lines.slice(start, i);
    const isLeading = start === 0;
    const isTrailing = i === lines.length;
    const keepHead = isLeading ? 0 : contextLines;
    const keepTail = isTrailing ? 0 : contextLines;
    const minFoldThreshold = keepHead + keepTail + 3;

    if (run.length < minFoldThreshold) {
      for (const line of run) entries.push({ kind: 'line', line });
      continue;
    }

    for (let k = 0; k < keepHead; k++) {
      entries.push({ kind: 'line', line: run[k] });
    }
    const hidden = run.slice(keepHead, run.length - keepTail);
    entries.push({ kind: 'fold', id: foldId++, hiddenCount: hidden.length, lines: hidden });
    for (let k = run.length - keepTail; k < run.length; k++) {
      entries.push({ kind: 'line', line: run[k] });
    }
  }
  return entries;
}

function clipSummary(text: string, maxLen = 110): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

function buildSummaryText(
  lines: DiffLine[],
  oldDisplay: string,
  newDisplay: string,
  oldEmpty: boolean,
  newEmpty: boolean,
  isCompactValue: boolean,
): string {
  if (oldEmpty && newEmpty) return '—';
  if (isCompactValue) {
    const left = oldEmpty ? '—' : oldDisplay.trim() || '（空）';
    const right = newEmpty ? '—' : newDisplay.trim() || '（空）';
    return `${left} → ${right}`;
  }
  // 优先展示第一条实质性新增（如果行内有精准新增分片，优先摘录新增部分）
  const firstAdd = lines.find((l) => l.type === 'add' && l.text.trim() !== '');
  if (firstAdd) {
    if (firstAdd.segments) {
      const addedPart = firstAdd.segments
        .filter((s) => s.type === 'add')
        .map((s) => s.text)
        .join('')
        .trim();
      if (addedPart) return `+ ${clipSummary(addedPart)}`;
    }
    return `+ ${clipSummary(firstAdd.text)}`;
  }
  const firstDel = lines.find((l) => l.type === 'del' && l.text.trim() !== '');
  if (firstDel) {
    if (firstDel.segments) {
      const delPart = firstDel.segments
        .filter((s) => s.type === 'del')
        .map((s) => s.text)
        .join('')
        .trim();
      if (delPart) return `- ${clipSummary(delPart)}`;
    }
    return `- ${clipSummary(firstDel.text)}`;
  }
  return clipSummary(newDisplay || oldDisplay || '—');
}

/** 计算旧值与新值的结构化 Diff 结果，供桌面端与管理后台渲染。 */
export function computeSignalDiff(
  oldRaw: string | null | undefined,
  newRaw: string | null | undefined,
): SignalDiffResult {
  const oldStripped = stripSignalTruncation(oldRaw);
  const newStripped = stripSignalTruncation(newRaw);

  // 仅当两端都未截断且都能解析为 JSON 结构时才双端美化，防止一端美化另一端未美化制造噪音 diff
  let oldDisplay = oldStripped.text;
  let newDisplay = newStripped.text;
  let isPrettyJson = false;

  if (!oldStripped.truncated && !newStripped.truncated) {
    const oldParsed = oldStripped.isEmpty ? undefined : tryParseJsonStructure(oldStripped.text);
    const newParsed = newStripped.isEmpty ? undefined : tryParseJsonStructure(newStripped.text);
    const bothJson =
      (oldStripped.isEmpty || oldParsed !== undefined) &&
      (newStripped.isEmpty || newParsed !== undefined) &&
      (oldParsed !== undefined || newParsed !== undefined);
    if (bothJson) {
      if (oldParsed !== undefined) oldDisplay = JSON.stringify(oldParsed, null, 2);
      if (newParsed !== undefined) newDisplay = JSON.stringify(newParsed, null, 2);
      isPrettyJson = true;
    }
  }

  const isCompactValue =
    !oldStripped.truncated &&
    !newStripped.truncated &&
    !oldDisplay.includes('\n') &&
    !newDisplay.includes('\n') &&
    oldDisplay.length <= COMPACT_VALUE_MAX_LEN &&
    newDisplay.length <= COMPACT_VALUE_MAX_LEN;

  const oldLines = splitLines(oldDisplay, oldStripped.isEmpty);
  const newLines = splitLines(newDisplay, newStripped.isEmpty);
  const lines = computeRawLineDiff(oldLines, newLines);
  attachInlineHighlights(lines);

  let addedCount = 0;
  let removedCount = 0;
  let unchangedCount = 0;
  for (const line of lines) {
    if (line.type === 'add') addedCount++;
    else if (line.type === 'del') removedCount++;
    else unchangedCount++;
  }

  const collapsed = collapseDiffLines(lines, 1);
  const summaryText = buildSummaryText(
    lines,
    oldDisplay,
    newDisplay,
    oldStripped.isEmpty,
    newStripped.isEmpty,
    isCompactValue,
  );

  return {
    lines,
    collapsed,
    oldDisplayText: oldDisplay,
    newDisplayText: newDisplay,
    oldTruncated: oldStripped.truncated,
    newTruncated: newStripped.truncated,
    isPrettyJson,
    isCompactValue,
    addedCount,
    removedCount,
    unchangedCount,
    summaryText,
  };
}
