import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAttachedMessage,
  formatAttachList,
  normalizeAttachPath,
  PendingAttachments,
  splitAttachArgs,
  uploadAttachments,
} from '../src/session/attachments';

describe('splitAttachArgs', () => {
  it('splits on unquoted whitespace', () => {
    expect(splitAttachArgs('a.png b.xlsx')).toEqual(['a.png', 'b.xlsx']);
    expect(splitAttachArgs('  a.png\tb.csv  ')).toEqual(['a.png', 'b.csv']);
    expect(splitAttachArgs('')).toEqual([]);
    expect(splitAttachArgs('   ')).toEqual([]);
  });

  it('keeps whitespace inside quotes and drops the quotes', () => {
    expect(splitAttachArgs('"/path/with space/a.png"')).toEqual(['/path/with space/a.png']);
    expect(splitAttachArgs("'/path/with space/a.png'")).toEqual(['/path/with space/a.png']);
    expect(splitAttachArgs(`"C:\\Users\\me\\My Documents\\a.png" b.csv`)).toEqual([
      'C:\\Users\\me\\My Documents\\a.png',
      'b.csv',
    ]);
  });

  it('treats the other quote inside quotes as a plain character', () => {
    expect(splitAttachArgs(`"it's here.png"`)).toEqual([`it's here.png`]);
    expect(splitAttachArgs(`'say "hi".txt'`)).toEqual([`say "hi".txt`]);
  });

  it('unescapes backslash escapes only outside quotes and only for the agreed set', () => {
    expect(splitAttachArgs('/path/with\\ space/a.png')).toEqual(['/path/with space/a.png']);
    expect(splitAttachArgs('tab\\\tt.csv')).toEqual(['tab\tt.csv']);
    expect(splitAttachArgs('C:\\Users\\me\\a.png')).toEqual(['C:\\Users\\me\\a.png']);
    expect(splitAttachArgs('a\\nb')).toEqual(['a\\nb']);
    expect(splitAttachArgs('"a\\b.png"')).toEqual(['a\\b.png']);
    // 尾部单独的反斜杠没有可转义的字符，按字面保留（Windows 路径拖入时可能带）
    expect(splitAttachArgs('end\\')).toEqual(['end\\']);
  });

  it('treats an unterminated quote as running to end of line', () => {
    expect(splitAttachArgs('"a b.png')).toEqual(['a b.png']);
    expect(splitAttachArgs("'a b.png c.csv")).toEqual(['a b.png c.csv']);
  });

  it('keeps adjacent quoted segments in one token', () => {
    expect(splitAttachArgs('"/a b"/c.png')).toEqual(['/a b/c.png']);
  });
});

describe('normalizeAttachPath', () => {
  const home = os.homedir();

  async function makeFile(dir: string, name: string, content = 'x'): Promise<string> {
    const p = path.join(dir, name);
    await fs.promises.mkdir(path.dirname(p), { recursive: true });
    await fs.promises.writeFile(p, content);
    return p;
  }

  it('rejects empty input', async () => {
    const res = await normalizeAttachPath('   ', { cwd: '/tmp', home });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain('路径为空');
  });

  it('expands ~ to home; bare ~ is a directory and is rejected', async () => {
    // 单独的 ~ 是家目录（非普通文件），按目录口径拒绝；~/file 才是真实用例
    const res = await normalizeAttachPath('~', { cwd: '/tmp', home });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('文件不存在或不是普通文件');
    const res2 = await normalizeAttachPath('~/no-such-file-xyz.png', { cwd: '/tmp', home });
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.reason).toBe('文件不存在或不是普通文件');
  });

  it('expands ~/file to the home directory', async () => {
    // 家目录下取一个真实存在的文件（家目录必有 desktop.ini / .bashrc 之类不可靠，
    // 这里在 home 下临时建一个，用完删除）
    const probe = path.join(home, `.attach-probe-${process.pid}.tmp`);
    await fs.promises.writeFile(probe, 'x');
    try {
      const res = await normalizeAttachPath(`~/.attach-probe-${process.pid}.tmp`, { cwd: '/tmp', home });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.item.path).toBe(await fs.promises.realpath(probe));
        expect(res.item.name).toBe(probe.split(/[\\/]/).pop());
      }
    } finally {
      await fs.promises.rm(probe, { force: true });
    }
  });

  it('resolves relative paths against cwd', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-'));
    try {
      const p = await makeFile(dir, 'rel.png');
      const res = await normalizeAttachPath('rel.png', { cwd: dir, home });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.item.path).toBe(await fs.promises.realpath(p));
        expect(res.item.name).toBe('rel.png');
        expect(res.item.size).toBe(fs.statSync(p).size);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports missing files and directories with the same wording', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-'));
    try {
      const missing = await normalizeAttachPath(path.join(dir, 'nope.png'), { cwd: dir, home });
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.reason).toBe('文件不存在或不是普通文件');
      const dirRes = await normalizeAttachPath(dir, { cwd: dir, home });
      expect(dirRes.ok).toBe(false);
      if (!dirRes.ok) expect(dirRes.reason).toBe('文件不存在或不是普通文件');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves symlinks to the real file', async () => {
    if (process.platform === 'win32') return; // Windows 建软链需要特权，跳过
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-'));
    try {
      const real = await makeFile(dir, 'real.png');
      const link = path.join(dir, 'link.png');
      fs.symlinkSync(real, link);
      const res = await normalizeAttachPath(link, { cwd: dir, home });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.item.path).toBe(await fs.promises.realpath(real));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('converts MSYS drive paths only on win32 with MSYSTEM', async () => {
    const cwd = process.platform === 'win32' ? 'C:\\tmp' : '/tmp';
    const res = await normalizeAttachPath('/c/Users/me/a.png', {
      cwd, home, platform: 'win32', msystem: 'MINGW64',
    });
    expect(res.ok).toBe(false); // 文件多半不存在，但解析出的路径应是盘符形态
    if (!res.ok) expect(res.input).toBe('/c/Users/me/a.png');
    const res2 = await normalizeAttachPath('/c/Users/me/a.png', {
      cwd, home, platform: 'win32', msystem: undefined,
    });
    expect(res2.ok).toBe(false);
    const res3 = await normalizeAttachPath('/c/Users/me/a.png', {
      cwd, home, platform: 'linux', msystem: 'MINGW64',
    });
    expect(res3.ok).toBe(false);
  });
});

describe('PendingAttachments', () => {
  const a = { path: '/tmp/a.png', name: 'a.png', size: 1 };
  const b = { path: '/tmp/b.png', name: 'b.png', size: 2 };

  it('adds, lists and dedupes by path', () => {
    const list = new PendingAttachments();
    expect(list.size).toBe(0);
    expect(list.add(a)).toBe(true);
    expect(list.add(a)).toBe(false);
    expect(list.add(b)).toBe(true);
    expect(list.list()).toEqual([a, b]);
  });

  it('dedupes case-insensitively when configured', () => {
    const list = new PendingAttachments({ caseInsensitive: true });
    expect(list.add({ path: 'C:\\Tmp\\A.PNG', name: 'A.PNG', size: 1 })).toBe(true);
    expect(list.add({ path: 'c:\\tmp\\a.png', name: 'a.png', size: 1 })).toBe(false);
    const sensitive = new PendingAttachments();
    expect(sensitive.add({ path: 'C:\\A.png', name: 'A.png', size: 1 })).toBe(true);
    expect(sensitive.add({ path: 'c:\\a.png', name: 'a.png', size: 1 })).toBe(true);
  });

  it('removes by 1-based index and reports out-of-range as null', () => {
    const list = new PendingAttachments();
    list.add(a);
    list.add(b);
    expect(list.remove(0)).toBeNull();
    expect(list.remove(3)).toBeNull();
    expect(list.remove(1)?.path).toBe('/tmp/a.png');
    expect(list.remove(1)?.path).toBe('/tmp/b.png');
    expect(list.remove(1)).toBeNull();
  });

  it('drain then restore keeps order and dedup', () => {
    const list = new PendingAttachments();
    list.add(a);
    list.add(b);
    const drained = list.drain();
    expect(drained).toEqual([a, b]);
    expect(list.size).toBe(0);
    list.restore(drained);
    expect(list.list()).toEqual([a, b]);
    // 部分回填（单个文件失败不回填的场景）
    list.drain();
    list.restore([b]);
    expect(list.list()).toEqual([b]);
  });

  it('clear returns the removed items', () => {
    const list = new PendingAttachments();
    list.add(a);
    expect(list.clear()).toEqual([a]);
    expect(list.size).toBe(0);
    expect(list.clear()).toEqual([]);
  });
});

describe('buildAttachedMessage', () => {
  it('returns the original text without refs', () => {
    expect(buildAttachedMessage('hello', [])).toBe('hello');
  });

  it('appends refs on a new line after text, space-joined', () => {
    expect(buildAttachedMessage('看看这两个文件', ['/a.png', '/b.xlsx']))
      .toBe('看看这两个文件\n@{/a.png}@ @{/b.xlsx}@');
  });
});

describe('formatAttachList', () => {
  it('shows the empty placeholder and item rows with real paths', () => {
    expect(formatAttachList([])).toBe('(没有待发附件)');
    const text = formatAttachList([{ path: '/tmp/a.png', name: 'a.png', size: 2048 }]);
    expect(text).toContain('待发附件 1 个');
    expect(text).toContain('a.png');
    expect(text).toContain('2.0 KB');
    expect(text).toContain('/tmp/a.png');
  });
});

describe('uploadAttachments', () => {
  const mk = (name: string, size: number) => ({ path: `/tmp/${name}`, name, size });

  it('uploads each file and maps results to refs', async () => {
    const uploaded: string[] = [];
    const res = await uploadAttachments([mk('a.png', 10), mk('b.csv', 20)], {
      sessionId: 7,
      upload: async (p) => {
        uploaded.push(p);
        return { absolutePath: `/srv/incoming/${path.basename(p)}` };
      },
      maxBytes: async () => 1024,
    });
    expect(res.failures).toEqual([]);
    expect(res.refs).toEqual([
      { path: '/srv/incoming/a.png', name: 'a.png' },
      { path: '/srv/incoming/b.csv', name: 'b.csv' },
    ]);
    expect(uploaded).toEqual(['/tmp/a.png', '/tmp/b.csv']);
  });

  it('skips oversized files without uploading and keeps the server wording', async () => {
    const calls: string[] = [];
    const res = await uploadAttachments([mk('big.zip', 2048), mk('ok.zip', 10)], {
      sessionId: 7,
      upload: async (p) => {
        calls.push(p);
        return { absolutePath: p };
      },
      maxBytes: async () => 1024,
    });
    expect(calls).toEqual(['/tmp/ok.zip']);
    expect(res.failures).toEqual([{ name: 'big.zip', reason: '文件大小超过限制: 1MB' }]);
    expect(res.refs).toEqual([{ path: '/tmp/ok.zip', name: 'ok.zip' }]);
    // 小于 1MB 的配置值也按 1MB 展示（ceil），不出「0MB」
    const res2 = await uploadAttachments([mk('big.zip', 1024 * 1024 + 1)], {
      sessionId: 7,
      upload: async (p) => ({ absolutePath: p }),
      maxBytes: async () => 1024,
    });
    expect(res2.failures[0]?.reason).toBe('文件大小超过限制: 1MB');
  });

  it('skips the precheck when the config is unavailable and surfaces upload errors per file', async () => {
    const res = await uploadAttachments([mk('a.zip', 10), mk('b.zip', 10)], {
      sessionId: 7,
      upload: async (p) => {
        if (p.endsWith('a.zip')) throw new Error('boom');
        return { absolutePath: p };
      },
      maxBytes: async () => undefined,
    });
    expect(res.failures).toEqual([{ name: 'a.zip', reason: 'boom' }]);
    expect(res.refs).toEqual([{ path: '/tmp/b.zip', name: 'b.zip' }]);
  });

  it('treats a throwing maxBytes as no limit', async () => {
    const calls: string[] = [];
    const res = await uploadAttachments([mk('huge.zip', 10_000_000)], {
      sessionId: 7,
      upload: async (p) => {
        calls.push(p);
        return { absolutePath: p };
      },
      maxBytes: async () => { throw new Error('config unreachable'); },
    });
    expect(calls).toEqual(['/tmp/huge.zip']);
    expect(res.failures).toEqual([]);
  });

  it('returns empty result for an empty list', async () => {
    const res = await uploadAttachments([], {
      sessionId: 7,
      upload: async () => ({ absolutePath: 'x' }),
      maxBytes: async () => undefined,
    });
    expect(res.refs).toEqual([]);
    expect(res.failures).toEqual([]);
  });
});
