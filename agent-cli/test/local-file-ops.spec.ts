import { promises as fsp } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeFileOp, FILE_OP_MAX_FRAME_BYTES } from '../src/local/file-ops';
import { copyLimits, executeWorkspaceWriteOp } from '../src/local/workspace-write-ops';

let tmpRoot: string | undefined;

async function makeWorkspace(): Promise<string> {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mao-fileops-'));
  return tmpRoot;
}

afterEach(async () => {
  if (tmpRoot) {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
    tmpRoot = undefined;
  }
});

function req(op: string, params: Record<string, unknown>, workspace: string, requestId = 'r1') {
  return { requestId, op, params, workspace } as Parameters<typeof executeFileOp>[1];
}

describe('executeFileOp（CLI 文件代理设备端执行器）', () => {
  it('list：目录优先名称排序、相对路径、mtime 字段', async () => {
    const ws = await makeWorkspace();
    await fsp.mkdir(path.join(ws, 'src'));
    await fsp.writeFile(path.join(ws, 'b.txt'), 'b');
    await fsp.writeFile(path.join(ws, 'a.txt'), 'a');
    await fsp.writeFile(path.join(ws, 'src', 'c.ts'), 'c');
    const frame = await executeFileOp(11, req('list', { dir: '.' }, ws));
    expect(frame.ok).toBe(true);
    const entries = (frame.data as { entries: Array<Record<string, unknown>> }).entries;
    expect(entries.map((e) => e.name)).toEqual(['src', 'a.txt', 'b.txt']);
    expect(entries[0]).toMatchObject({ path: 'src', isDirectory: true, isSymlink: false });
    expect(typeof entries[1].mtime).toBe('number');
  });

  it('list：超过 500 条时按 readdir 原始条目数判 truncated（排序前计数）', async () => {
    const ws = await makeWorkspace();
    await Promise.all(Array.from({ length: 501 }, (_, i) => fsp.writeFile(path.join(ws, `f${String(i).padStart(3, '0')}.txt`), 'x')));
    const frame = await executeFileOp(11, req('list', {}, ws));
    expect(frame.ok).toBe(true);
    expect((frame.data as { truncated: boolean }).truncated).toBe(true);
    expect((frame.data as { entries: unknown[] }).entries).toHaveLength(500);
  });

  it('list：目录不存在返回桌面同款文案', async () => {
    const ws = await makeWorkspace();
    const frame = await executeFileOp(11, req('list', { dir: 'ghost' }, ws));
    expect(frame.ok).toBe(false);
    expect(frame.error).toBe('Directory does not exist');
  });

  it('containment：.. 逃逸与绝对路径越界一律拒绝', async () => {
    const ws = await makeWorkspace();
    const outside = path.join(os.tmpdir(), 'mao-fileops-outside.txt');
    await fsp.writeFile(outside, 'no');
    try {
      const frame = await executeFileOp(11, req('read', { path: '../escape.txt' }, ws));
      expect(frame.ok).toBe(false);
      expect(frame.error).toBe('路径越出工作区范围');
      const abs = await executeFileOp(11, req('read', { path: outside }, ws));
      expect(abs.ok).toBe(false);
      expect(abs.error).toBe('路径越出工作区范围');
    } finally {
      await fsp.rm(outside, { force: true });
    }
  });

  it('containment：工作区根退化与大小写变体 fail closed（与桌面同一组向量，D6）', async () => {
    // workspace='/'：包含性失去意义，一律拒绝
    const root = await executeFileOp(11, req('read', { path: '/etc/passwd' }, '/'));
    expect(root.ok).toBe(false);
    expect(root.error).toBe('路径越出工作区范围');
    // 大小写不归一：POSIX 上大小写变体按越界拒绝（与桌面词法实现同一 fail-closed 口径）
    const ws = await makeWorkspace();
    const frame = await executeFileOp(11, req('read', { path: path.join(ws.toUpperCase(), 'x.txt') }, ws));
    expect(frame.ok).toBe(false);
    expect(frame.error).toBe('路径越出工作区范围');
  });

  it('read：文本行窗口与 total_lines', async () => {
    const ws = await makeWorkspace();
    await fsp.writeFile(path.join(ws, 'a.txt'), Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join('\n'));
    const frame = await executeFileOp(11, req('read', { path: 'a.txt', offset: 28, limit: 5 }, ws));
    expect(frame.ok).toBe(true);
    expect((frame.data as { content: string }).content).toBe('line-29\nline-30');
    expect((frame.data as { total_lines: number }).total_lines).toBe(30);
    const full = await executeFileOp(11, req('read', { path: 'a.txt' }, ws));
    expect((full.data as { content: string }).content.split('\n')).toHaveLength(30);
  });

  it('read：PDF 走 data_uri 形状', async () => {
    const ws = await makeWorkspace();
    await fsp.writeFile(path.join(ws, 'doc.pdf'), Buffer.from('%PDF-1.4 fake'));
    const frame = await executeFileOp(11, req('read', { path: 'doc.pdf' }, ws));
    expect(frame.ok).toBe(true);
    expect(frame.data).toMatchObject({
      content: `PDF 文件：${path.join(ws, 'doc.pdf')}`,
      total_lines: 0,
      media_type: 'pdf',
      mime: 'application/pdf',
    });
    expect((frame.data as { data_uri: string }).data_uri.startsWith('data:application/pdf;base64,')).toBe(true);
  });

  it('read：图片返回 data_uri 形状（CLI 不带 width/height，与桌面已知差异）', async () => {
    const ws = await makeWorkspace();
    // PNG 魔数 + 填充：通过 detectMimeFromBytes 校验
    const magic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await fsp.writeFile(path.join(ws, 'pic.png'), Buffer.concat([magic, Buffer.alloc(64)]));
    const frame = await executeFileOp(11, req('read', { path: 'pic.png' }, ws));
    expect(frame.ok).toBe(true);
    expect(frame.data).toMatchObject({ total_lines: 0, media_type: 'image', mime: 'image/png' });
    expect((frame.data as { data_uri: string }).data_uri.startsWith('data:image/png;base64,')).toBe(true);
    expect(frame.data).not.toHaveProperty('width');
  });

  it('read：大图（base64 后超 700KB）被预检拒绝——CLI 不缩放的已知差异锚定', async () => {
    const ws = await makeWorkspace();
    const magic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // ~600KB 原图：在 5MB 图片上限内，但 base64 后 ~800KB 超回帧上限
    const buffer = Buffer.concat([magic, Buffer.alloc(600 * 1024, 0x61)]);
    await fsp.writeFile(path.join(ws, 'big.png'), buffer);
    const frame = await executeFileOp(11, req('read', { path: 'big.png' }, ws));
    expect(frame.ok).toBe(false);
    expect(frame.error).toBe('文件过大，移动端暂不支持查看该文件');
    expect(frame).not.toHaveProperty('data');
  });

  it('search：文件名子串匹配、默认 100 上限、仅排除 .git / node_modules', async () => {
    const ws = await makeWorkspace();
    await fsp.mkdir(path.join(ws, 'node_modules'));
    await fsp.mkdir(path.join(ws, '.git'));
    await fsp.mkdir(path.join(ws, 'target'));
    await fsp.writeFile(path.join(ws, 'node_modules', 'report-skip.txt'), 'x');
    await fsp.writeFile(path.join(ws, '.git', 'report-skip.txt'), 'x');
    await fsp.writeFile(path.join(ws, 'target', 'report-hit.txt'), 'x');
    // 根目录无命中：BFS 继续下钻，能证明 .git / node_modules 被排除、target（十二目录表之一但 search 不用它）仍被扫描
    const frame = await executeFileOp(11, req('search', { pattern: 'REPORT' }, ws));
    expect(frame.ok).toBe(true);
    const data = frame.data as { entries: Array<{ name: string }>; truncated: boolean };
    expect(data.entries.map((e) => e.name).sort()).toEqual(['report-hit.txt']);
    expect(data.truncated).toBe(false);
    // 根目录 150 个命中：BFS 在根层就触顶（与桌面同款早退语义），truncated 置位
    await Promise.all(Array.from({ length: 150 }, (_, i) => fsp.writeFile(path.join(ws, `report-${String(i).padStart(3, '0')}.txt`), 'x')));
    const capped = await executeFileOp(11, req('search', { pattern: 'REPORT' }, ws));
    expect((capped.data as { entries: unknown[] }).entries).toHaveLength(100);
    expect((capped.data as { truncated: boolean }).truncated).toBe(true);
  });

  it('files：递归跳过隐藏文件与 IGNORED_DIRS、filter 匹配、剥离 mtime、早退收集', async () => {
    const ws = await makeWorkspace();
    await fsp.mkdir(path.join(ws, 'node_modules'));
    await fsp.mkdir(path.join(ws, 'src'));
    await fsp.writeFile(path.join(ws, '.hidden.txt'), 'x');
    await fsp.writeFile(path.join(ws, 'node_modules', 'dep.txt'), 'x');
    await fsp.writeFile(path.join(ws, 'report.txt'), 'x');
    await Promise.all(Array.from({ length: 25 }, (_, i) => fsp.writeFile(path.join(ws, 'src', `report-${String(i).padStart(2, '0')}.txt`), 'x')));
    const frame = await executeFileOp(11, req('files', { filter: 'report', limit: 20 }, ws));
    expect(frame.ok).toBe(true);
    const files = frame.data as Array<Record<string, unknown>>;
    expect(files).toHaveLength(20);
    expect(files.every((f) => !('mtime' in f))).toBe(true);
    expect(files.some((f) => f.path === 'report.txt')).toBe(true);
    expect(files.every((f) => !String(f.path).includes('node_modules') && !String(f.path).includes('.hidden'))).toBe(true);
  });

  it('中文长文本超 700KB 被预检拒绝且错误帧远小于上限（字符串 length 预检会漏检）', async () => {
    const ws = await makeWorkspace();
    const big = '中'.repeat(300_000);
    expect(big.length).toBeLessThan(FILE_OP_MAX_FRAME_BYTES);
    await fsp.writeFile(path.join(ws, 'log.txt'), big);
    const frame = await executeFileOp(11, req('read', { path: 'log.txt' }, ws));
    expect(frame.ok).toBe(false);
    expect(frame.error).toBe('文件过大，移动端暂不支持查看该文件');
    expect(Buffer.byteLength(JSON.stringify(frame), 'utf8')).toBeLessThan(200);
  });

  it('未知 op 收敛为失败帧', async () => {
    const ws = await makeWorkspace();
    const unknown = await executeFileOp(11, req('evil', {}, ws));
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain('不支持的文件操作类型');
  });
});

describe('executeFileOp 写操作（技术方案 2026-12-28）+ upload', () => {
  it('mkdir / write / rename / move / delete / copy 基本语义与 code 透传', async () => {
    const ws = await makeWorkspace();
    const mkdir = await executeFileOp(11, req('mkdir', { path: 'docs/new' }, ws));
    expect(mkdir).toMatchObject({ ok: true, data: { path: 'docs/new' } });
    const dup = await executeFileOp(11, req('mkdir', { path: 'docs/new' }, ws));
    expect(dup).toMatchObject({ ok: false, error: '目录已存在', code: 3045 });

    const write = await executeFileOp(11, req('write', { path: 'docs/a.md', content: 'hello' }, ws));
    expect(write).toMatchObject({ ok: true, data: { path: 'docs/a.md' } });
    expect(await fsp.readFile(path.join(ws, 'docs/a.md'), 'utf8')).toBe('hello');
    const noOverwrite = await executeFileOp(11, req('write', { path: 'docs/a.md', content: 'x' }, ws));
    expect(noOverwrite).toMatchObject({ ok: false, error: '目标已存在', code: 3045 });
    await expect(executeFileOp(11, req('write', { path: 'docs/a.md', content: 'next', overwrite: true }, ws)))
      .resolves.toMatchObject({ ok: true });
    expect(await fsp.readFile(path.join(ws, 'docs/a.md'), 'utf8')).toBe('next');
    const nul = await executeFileOp(11, req('write', { path: 'docs/x', content: 'a\0b' }, ws));
    expect(nul).toMatchObject({ ok: false, error: '文件内容不能包含空字节', code: 2001 });

    const renamed = await executeFileOp(11, req('rename', { path: 'docs/a.md', newName: 'b.md' }, ws));
    expect(renamed).toMatchObject({ ok: true, data: { path: 'docs/b.md' } });
    const badName = await executeFileOp(11, req('rename', { path: 'docs/b.md', newName: '..\\x' }, ws));
    expect(badName).toMatchObject({ ok: false, error: '名称不合法', code: 2001 });
    const badColon = await executeFileOp(11, req('rename', { path: 'docs/b.md', newName: 'a:b' }, ws));
    expect(badColon).toMatchObject({ ok: false, error: '名称不合法', code: 2001 });

    const moved = await executeFileOp(11, req('move', { from: 'docs/b.md', to: 'moved.md' }, ws));
    expect(moved).toMatchObject({ ok: true, data: { path: 'moved.md' } });
    const copied = await executeFileOp(11, req('copy', { from: 'moved.md', to: 'copy.md' }, ws));
    expect(copied).toMatchObject({ ok: true, data: { path: 'copy.md' } });
    await executeFileOp(11, req('copy', { from: 'moved.md', to: 'copy.md', overwrite: true }, ws));
    const dirCopy = await executeFileOp(11, req('copy', { from: 'docs', to: 'docs-copy' }, ws));
    expect(dirCopy).toMatchObject({ ok: true, data: { path: 'docs-copy' } });
    expect(await fsp.stat(path.join(ws, 'docs-copy/new')).then((s) => s.isDirectory())).toBe(true);
    const copyIntoItself = await executeFileOp(11, req('copy', { from: 'docs', to: 'docs/new' }, ws));
    expect(copyIntoItself).toMatchObject({ ok: false, error: '不能复制到自身内部', code: 2001 });

    const deleted = await executeFileOp(11, req('delete', { path: 'docs-copy' }, ws));
    expect(deleted).toMatchObject({ ok: true, data: { path: 'docs-copy' } });
    const rootDelete = await executeFileOp(11, req('delete', { path: '.' }, ws));
    expect(rootDelete).toMatchObject({ ok: false, error: '不能操作工作区根目录', code: 2001 });
  });

  it('containment：.. / 绝对 / 父级 symlink 逃逸 / 目标 symlink 码与文案', async () => {
    const ws = await makeWorkspace();
    const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'mao-fileops-out-'));
    try {
      await fsp.writeFile(path.join(outside, 'target.txt'), 'outside');
      await fsp.symlink(outside, path.join(ws, 'escape'))
      const escaped = await executeFileOp(11, req('mkdir', { path: 'escape/new' }, ws));
      expect(escaped).toMatchObject({ ok: false, error: '路径访问被拒绝', code: 1002 });
      const badPath = await executeFileOp(11, req('mkdir', { path: '../x' }, ws));
      expect(badPath).toMatchObject({ ok: false, error: '文件路径不合法', code: 2001 });
      const badAbs = await executeFileOp(11, req('mkdir', { path: '/etc/passwd' }, ws));
      expect(badAbs).toMatchObject({ ok: false, error: '文件路径不合法', code: 2001 });

      await fsp.symlink(path.join(outside, 'target.txt'), path.join(ws, 'leaf-sym.txt'))
      const leafWrite = await executeFileOp(11, req('write', { path: 'leaf-sym.txt', content: 'x', overwrite: true }, ws));
      expect(leafWrite).toMatchObject({ ok: false, error: '路径访问被拒绝', code: 1002 });

      // 指向工作区内的目标 symlink → 2001 目标是符号链接
      await fsp.writeFile(path.join(ws, 'real.txt'), 'r');
      await fsp.symlink(path.join(ws, 'real.txt'), path.join(ws, 'in-sym.txt'));
      const insideSym = await executeFileOp(11, req('write', { path: 'in-sym.txt', content: 'x', overwrite: true }, ws));
      expect(insideSym).toMatchObject({ ok: false, error: '目标是符号链接', code: 2001 });

      // delete symlink 只删链接本身
      const delLink = await executeFileOp(11, req('delete', { path: 'escape' }, ws));
      expect(delLink.ok).toBe(true);
      expect(await fsp.readFile(path.join(outside, 'target.txt'), 'utf8')).toBe('outside');
    } finally {
      await fsp.rm(outside, { recursive: true, force: true });
    }
  });

  it('copy 上限（copyLimits 可调）与目录含 symlink 原样复制', async () => {
    const ws = await makeWorkspace();
    await fsp.mkdir(path.join(ws, 'src'));
    await fsp.writeFile(path.join(ws, 'src/a.txt'), 'a');
    await fsp.symlink('a.txt', path.join(ws, 'src/link'));
    const copied = await executeFileOp(11, req('copy', { from: 'src', to: 'src-copy' }, ws));
    expect(copied.ok).toBe(true);
    expect(await fsp.readlink(path.join(ws, 'src-copy/link'))).toBe('a.txt');
    const before = { ...copyLimits };
    copyLimits.entries = 1;
    try {
      const tooBig = await executeFileOp(11, req('copy', { from: 'src', to: 'too-big' }, ws));
      expect(tooBig).toMatchObject({ ok: false, error: '复制内容过大，请改走下载-上传', code: 2001 });
    } finally {
      copyLimits.entries = before.entries;
      copyLimits.bytes = before.bytes;
    }
  });

  it('upload：HTTP 拉取流式写盘、apiBase 解析、3045 / 冲突 / 凭据 / size 校验', async () => {
    const ws = await makeWorkspace();
    const served = new Map([
      ['/api/v1/files/local-upload-staged', Buffer.from('hello')],
      ['/sub-b.txt', Buffer.from('world!')],
    ]);
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (!url.searchParams.get('ticket')) {
        res.statusCode = 403;
        res.end('denied');
        return;
      }
      const body = served.get(url.pathname);
      if (!body) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address != null ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const ok = await executeFileOp(11, req('upload', {
        dir: 'docs',
        files: [
          { relativePath: 'a.txt', size: 5, url: '/api/v1/files/local-upload-staged?id=u&index=0&ticket=t' },
          { relativePath: 'sub/b.txt', size: 6, url: `${base}/sub-b.txt?ticket=t` },
        ],
      }, ws), { apiBase: base });
      expect(ok).toMatchObject({ ok: true, data: { path: 'docs' } });
      expect(await fsp.readFile(path.join(ws, 'docs/a.txt'), 'utf8')).toBe('hello');
      expect(await fsp.readFile(path.join(ws, 'docs/sub/b.txt'), 'utf8')).toBe('world!');

      const exists = await executeFileOp(11, req('upload', {
        dir: 'docs',
        files: [{ relativePath: 'a.txt', size: 5, url: `${base}/api/v1/files/local-upload-staged?ticket=t` }],
      }, ws), { apiBase: base });
      expect(exists).toMatchObject({ ok: false, error: '目标已存在', code: 3045 });
      const overwrite = await executeFileOp(11, req('upload', {
        dir: 'docs',
        overwrite: true,
        files: [{ relativePath: 'a.txt', size: 5, url: `${base}/api/v1/files/local-upload-staged?ticket=t` }],
      }, ws), { apiBase: base });
      expect(overwrite.ok).toBe(true);

      const conflict = await executeFileOp(11, req('upload', {
        dir: '.',
        files: [
          { relativePath: 'p', size: 5, url: `${base}/api/v1/files/local-upload-staged?ticket=t` },
          { relativePath: 'p/q.txt', size: 5, url: `${base}/api/v1/files/local-upload-staged?ticket=t` },
        ],
      }, ws), { apiBase: base });
      expect(conflict).toMatchObject({ ok: false, error: '上传路径互相冲突', code: 2001 });

      const denied = await executeFileOp(11, req('upload', {
        dir: '.',
        files: [{ relativePath: 'x.txt', size: 5, url: `${base}/api/v1/files/local-upload-staged` }],
      }, ws), { apiBase: base });
      expect(denied).toMatchObject({ ok: false, error: '上传凭据无效或已过期', code: 2001 });

      const sizeMismatch = await executeFileOp(11, req('upload', {
        dir: '.',
        files: [{ relativePath: 'bad.txt', size: 99, url: `${base}/api/v1/files/local-upload-staged?ticket=t` }],
      }, ws), { apiBase: base });
      expect(sizeMismatch).toMatchObject({ ok: false, error: '上传内容不完整', code: 2001 });
      await expect(fsp.stat(path.join(ws, 'bad.txt'))).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('executeWorkspaceWriteOp 未知 op 与非法参数永不抛错', async () => {
    const ws = await makeWorkspace();
    const unknown = await executeWorkspaceWriteOp(ws, 'chmod', {});
    expect(unknown).toMatchObject({ ok: false, code: 2001 });
    const missing = await executeWorkspaceWriteOp(ws, 'mkdir', {});
    expect(missing).toMatchObject({ ok: false, error: '缺少文件路径', code: 2001 });
    const nullParams = await executeWorkspaceWriteOp(ws, 'mkdir', null as never);
    expect(nullParams.ok).toBe(false);
  });

  it('路径边界：..foo 合法名称不误判越界；newName 超 255 字节拒绝；fs 错误收敛中文文案', async () => {
    const ws = await makeWorkspace();
    const mkdir = await executeFileOp(11, req('mkdir', { path: '..env.d' }, ws));
    expect(mkdir).toMatchObject({ ok: true, data: { path: '..env.d' } });
    const write = await executeFileOp(11, req('write', { path: '..env.d/k', content: 'v' }, ws));
    expect(write).toMatchObject({ ok: true, data: { path: '..env.d/k' } });
    expect(await fsp.readFile(path.join(ws, '..env.d/k'), 'utf8')).toBe('v');

    await fsp.writeFile(path.join(ws, 'f.txt'), 'x');
    const tooLongAscii = await executeFileOp(11, req('rename', { path: 'f.txt', newName: 'a'.repeat(256) }, ws));
    expect(tooLongAscii).toMatchObject({ ok: false, error: '名称过长', code: 2001 });
    const tooLongUtf8 = await executeFileOp(11, req('rename', { path: 'f.txt', newName: '中'.repeat(86) }, ws));
    expect(tooLongUtf8).toMatchObject({ ok: false, error: '名称过长', code: 2001 });

    // 底层 fs 抛英文 errno 时不泄露原始信息
    const originalMkdir = fsp.mkdir;
    (fsp as { mkdir: typeof fsp.mkdir }).mkdir = async () => {
      throw Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' });
    };
    try {
      const denied = await executeFileOp(11, req('mkdir', { path: 'denied' }, ws));
      expect(denied).toMatchObject({ ok: false, error: '没有权限', code: 2001 });
    } finally {
      (fsp as { mkdir: typeof fsp.mkdir }).mkdir = originalMkdir;
    }
  });
});
