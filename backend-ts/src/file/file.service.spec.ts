import { mkdirSync, writeFileSync, existsSync, readFileSync, symlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { useTmpDir } from '../testing/tmp-dir.js';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { FileEntityRepository, FileService, type FileEntity } from './file.service.js';
import { WorkspaceBrowseService } from './workspace-browse.service.js';
import { PathSandbox } from '../harness/safety/path-sandbox.js';
import { isSensitive, envVarNameForDomain, ASKPASS } from './git-write-operation.service.js';
import { GitCommitMessageService } from './git-commit-message.service.js';
import { LlmUsageService } from '../usage/llm-usage.service.js';
import { spawnSync } from 'node:child_process';
import { writeFileSync as writeSync } from 'node:fs';
import { chmodSync } from 'node:fs';

describe('FileService', () => {
  async function setup() {
    const dir = useTmpDir('mao-file-');
    const repo = {
      insert: vi.fn(async (file) => {
        file.id = 1;
        return 1;
      }),
      findById: vi.fn(),
      list: vi.fn(),
      logicalDelete: vi.fn(),
    } as unknown as FileEntityRepository;
    const service = new FileService(repo, join(dir, 'uploads'), async () => 1);
    return { dir, repo, service };
  }

  it('uploadListGetPathAndDeleteFiles', async () => {
    const { repo, service } = await setup();
    const saved = await service.uploadFile(Buffer.from('hello'), 'hello.txt', 'text/plain', 7, 11);
    expect(saved.originalName).toBe('hello.txt');
    expect(saved.storedName.endsWith('.txt')).toBe(true);
    expect(saved.fileSize).toBe(5);
    expect(existsSync(saved.filePath)).toBe(true);
    expect(repo.insert).toHaveBeenCalledWith(saved);

    vi.mocked(repo.findById).mockResolvedValue(saved);
    vi.mocked(repo.list).mockResolvedValue([saved]);
    expect(await service.getFile(1)).toBe(saved);
    expect(await service.getFilePath(1)).toBe(saved.filePath);
    expect(await service.listFiles(7, 11)).toEqual([saved]);

    await service.deleteFile(1);
    expect(existsSync(saved.filePath)).toBe(false);
    expect(repo.logicalDelete).toHaveBeenCalledWith(1);
  });

  it('uploadRejectsEmptyOrOversizedAndPathLookupRejectsMissingFile', async () => {
    const { repo, service } = await setup();
    await expect(service.uploadFile(Buffer.alloc(0), 'empty.txt', 'text/plain', 1, null)).rejects.toBeInstanceOf(BusinessException);
    await expect(service.uploadFile(Buffer.alloc(2 * 1024 * 1024), 'big.bin', 'application/octet-stream', 1, null)).rejects.toBeInstanceOf(BusinessException);
    vi.mocked(repo.findById).mockResolvedValue(null);
    await expect(service.getFilePath(404)).rejects.toBeInstanceOf(BusinessException);
    await service.deleteFile(404);
  });

  it('uploadIncomingFileSavesToIncomingDirAndRejectsOversized', async () => {
    const { dir, service } = await setup();
    const incomingDir = join(dir, 'runtime', '7', '11', 'incoming');
    const saved = await service.uploadIncomingFile(Buffer.from('abc'), 'doc.pdf', 'application/pdf', 7, 11, incomingDir);
    expect(saved.sessionId).toBe(11);
    expect(saved.storedName.endsWith('.pdf')).toBe(true);
    expect(saved.filePath.startsWith(incomingDir)).toBe(true);
    expect(existsSync(saved.filePath)).toBe(true);
    expect(readFileSync(saved.filePath, 'utf8')).toBe('abc');

    await expect(
      service.uploadIncomingFile(Buffer.alloc(2 * 1024 * 1024), 'big.bin', 'application/octet-stream', 7, 11, incomingDir),
    ).rejects.toBeInstanceOf(BusinessException);
  });

  it('uploadIncomingFileStripsPathTraversalFromFilename', async () => {
    const { dir, service } = await setup();
    const incomingDir = join(dir, 'runtime', '7', '11', 'incoming');
    // 文件名内嵌路径分隔符时，storedName 必须只含安全字符，落盘仍位于 incoming 内
    const saved = await service.uploadIncomingFile(
      Buffer.from('x'), '../../evil.txt', 'text/plain', 7, 11, incomingDir,
    );
    expect(saved.storedName).toBe('evil.txt');
    expect(saved.originalName).toBe('evil.txt');
    expect(saved.filePath).toBe(join(incomingDir, saved.storedName));
    expect(existsSync(saved.filePath)).toBe(true);
    expect(saved.filePath.includes('..')).toBe(false);
  });

  it('uploadIncomingFileKeepsOriginalNameAndResolvesConflicts', async () => {
    const { dir, service } = await setup();
    const incomingDir = join(dir, 'runtime', '7', '11', 'incoming');
    const first = await service.uploadIncomingFile(Buffer.from('a'), '报告 最终版.pdf', 'application/pdf', 7, 11, incomingDir);
    expect(first.storedName).toBe('报告 最终版.pdf');

    const second = await service.uploadIncomingFile(Buffer.from('b'), '报告 最终版.pdf', 'application/pdf', 7, 11, incomingDir);
    expect(second.storedName).toBe('报告 最终版-2.pdf');
    expect(second.filePath).toBe(join(incomingDir, second.storedName));
    expect(existsSync(second.filePath)).toBe(true);
  });

  it('sanitizeHandlesUrlEncodedTraversalAndKeepsNormalNames', async () => {
    const { dir, service } = await setup();
    const incomingDir = join(dir, 'runtime', '7', '12', 'incoming');
    // URL 编码穿越变体：文件名不能拼出可逃逸的 storedName，且正常名字（含 %2e 字面量）不被破坏
    const evil = await service.uploadIncomingFile(
      Buffer.from('x'), '..%2F..%2Fevil.txt', 'text/plain', 7, 12, incomingDir,
    );
    expect(evil.storedName).toBe('.._.._evil.txt');
    expect(evil.filePath).toBe(join(incomingDir, evil.storedName));
    expect(existsSync(evil.filePath)).toBe(true);
    expect(evil.filePath.includes('/../')).toBe(false);

    const normal = await service.uploadIncomingFile(
      Buffer.from('y'), '100%2e5.xlsx', 'application/octet-stream', 7, 12, incomingDir,
    );
    expect(normal.originalName).toBe('100.5.xlsx');
    expect(normal.storedName.endsWith('.xlsx')).toBe(true);
  });

  it('listFilesFiltersOutIncomingUploads', async () => {
    const { repo, service } = await setup();
    vi.mocked(repo.list).mockResolvedValue([
      {
        id: 1, originalName: 'a.txt', storedName: 'a.txt', filePath: '/uploads/a.txt', fileSize: 1, uploaderId: 7,
      },
      {
        id: 2, originalName: 'b.pdf', storedName: 'b.pdf',
        filePath: join(service.uploadDir === '' ? '' : '/runtime', '7', '11', 'incoming', 'b.pdf'),
        fileSize: 2, uploaderId: 7,
      },
    ] as unknown as FileEntity[]);
    const files = await service.listFiles(7, 11);
    expect(files).toHaveLength(1);
    expect(files[0].originalName).toBe('a.txt');
  });

  it('uploadInfersImageMimeAndExtensionFromMagicBytes', async () => {
    const { service } = await setup();
    const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2]);
    const saved = await service.uploadFile(jpeg, 'vsg_output_1784513632639', 'application/octet-stream', 1, 2);
    expect(saved.mimeType).toBe('image/jpeg');
    expect(saved.originalName.endsWith('.jpg')).toBe(true);
    expect(saved.storedName.endsWith('.jpg')).toBe(true);
    expect(existsSync(saved.filePath)).toBe(true);
  });

  it('listWorkspaceFilesFiltersIgnoredDirsAndSortsRecentFirst', async () => {
    const { dir, service } = await setup();
    const workspace = join(dir, 'workspace');
    mkdirSync(join(workspace, 'src'), { recursive: true });
    mkdirSync(join(workspace, '.git'), { recursive: true });
    writeFileSync(join(workspace, 'src', 'App.java'), 'class App {}');
    writeFileSync(join(workspace, 'README.md'), 'readme');
    writeFileSync(join(workspace, '.git', 'config'), 'ignored');
    const all = service.listWorkspaceFiles(workspace, null, 10);
    const filtered = service.listWorkspaceFiles(workspace, 'app', 10);
    expect(all.map((f) => f.path)).toEqual(expect.arrayContaining(['src/App.java', 'README.md']));
    expect(all.map((f) => f.path)).not.toContain('.git/config');
    expect(filtered.map((f) => f.name)).toEqual(['App.java']);
    expect(service.listWorkspaceFiles(join(workspace, 'missing'), null, 10)).toEqual([]);
  });
});

describe('WorkspaceBrowseService', () => {
  it('listsDirectoriesAndReadsFileSlices', async () => {
    const dir = useTmpDir('mao-ws-');
    const workspace = join(dir, 'workspace');
    mkdirSync(join(workspace, 'dir'), { recursive: true });
    writeFileSync(join(workspace, 'dir', 'a.txt'), 'line1\nline2\nline3');
    writeFileSync(join(workspace, 'root.txt'), 'root');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    const listing = service.listDirectory(workspace, '.');
    expect(listing.truncated).toBe(false);
    expect(listing.entries.map((e) => e.name)).toEqual(expect.arrayContaining(['dir', 'root.txt']));
    expect(listing.entries[0].isDirectory).toBe(true);
    const content = await service.readFile(workspace, 'dir/a.txt', 1, 1);
    expect(content.content).toBe('line2');
    expect(content.total_lines).toBe(3);
    expect(() => service.listDirectory(workspace, 'missing')).toThrow(BusinessException);
    expect(() => service.listDirectory(workspace, 'root.txt')).toThrow(BusinessException);
    await expect(service.readFile(workspace, '', 0, 1)).rejects.toBeInstanceOf(BusinessException);
    await expect(service.readFile(workspace, 'missing.txt', 0, 1)).rejects.toBeInstanceOf(BusinessException);
    await expect(service.readFile(workspace, 'dir', 0, 1)).rejects.toBeInstanceOf(BusinessException);
  });

  it('rejectsPathsOutsideTheWorkspace', async () => {
    const dir = useTmpDir('mao-ws-out-');
    const workspace = join(dir, 'workspace');
    const outside = join(dir, 'outside');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'note.txt'), 'outside line1\noutside line2');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    // 越界收口（技术方案 §5.9）：相对穿越与绝对路径一律拒绝，含符号链接逃逸
    await expect(service.readFile(workspace, join('..', 'outside', 'note.txt'), 0, 10))
      .rejects.toMatchObject({ code: ErrorCode.FORBIDDEN.code });
    await expect(service.readFile(workspace, join(outside, 'note.txt'), 0, 10))
      .rejects.toMatchObject({ code: ErrorCode.FORBIDDEN.code });
    expect(() => service.listDirectory(workspace, relative(workspace, outside)))
      .toThrow(BusinessException);
    expect(() => service.listDirectory(workspace, join('..', 'outside')))
      .toThrow(BusinessException);
    // 工作区内正常读取不受影响
    const inside = join(workspace, 'inside.txt');
    writeFileSync(inside, 'inside');
    const ok = await service.readFile(workspace, 'inside.txt', 0, 10);
    expect(ok.content).toBe('inside');
  });

  it('rejectsSymlinkEscapeOutsideTheWorkspace', async () => {
    const dir = useTmpDir('mao-ws-link-');
    const workspace = join(dir, 'workspace');
    const outside = join(dir, 'outside');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'note.txt'), 'outside line1');
    symlinkSync(join(outside, 'note.txt'), join(workspace, 'leak.txt'));
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    await expect(service.readFile(workspace, 'leak.txt', 0, 10))
      .rejects.toMatchObject({ code: ErrorCode.FORBIDDEN.code });
    expect(() => service.listDirectory(workspace, 'leak.txt')).toThrow(BusinessException);
  });

  it('readsPngImageWithDataUri', async () => {
    const dir = useTmpDir('mao-ws-');
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    writeFileSync(join(workspace, 'icon.png'), png);
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    const content = await service.readFile(workspace, 'icon.png', 0, 5000);
    expect(content.media_type).toBe('image');
    expect(content.mime).toBe('image/png');
    expect(content.data_uri?.startsWith('data:image/png;base64,')).toBe(true);
    expect(content.total_lines).toBe(0);
  });

  it('readsSvgImageWithDataUri', async () => {
    const dir = useTmpDir('mao-ws-svg-');
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(
      join(workspace, 'favicon.svg'),
      '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#0066cc"/></svg>',
    );
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    const content = await service.readFile(workspace, 'favicon.svg', 0, 5000);
    expect(content.media_type).toBe('image');
    expect(content.mime).toBe('image/svg+xml');
    expect(content.data_uri?.startsWith('data:image/svg+xml;base64,')).toBe(true);
  });

  it('rejectsSvgExtensionWithNonSvgContent', async () => {
    const dir = useTmpDir('mao-ws-svg-');
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'fake.svg'), 'just some text, no svg tag');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    await expect(service.readFile(workspace, 'fake.svg', 0, 5000)).rejects.toThrow(/不支持的图片格式/);
    await expect(service.thumbnail(workspace, 'fake.svg', 160)).rejects.toThrow(/不支持的图片格式/);
  });

  it('generatesWebpThumbnailAndCachesByFileSignature', async () => {
    const dir = useTmpDir('mao-ws-thumb-');
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    writeFileSync(join(workspace, 'icon.png'), png);
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));

    const first = await service.thumbnail(workspace, 'icon.png', 96);
    expect(first.mime).toBe('image/webp');
    expect(first.bytes.length).toBeGreaterThan(0);

    // 内容变更后 mtime/size 变化 → key 失效，重新生成而不是回旧缓存
    const bigger = await sharp({ create: { width: 300, height: 120, channels: 3, background: '#ff0000' } })
      .png().toBuffer();
    writeFileSync(join(workspace, 'icon.png'), bigger);
    const second = await service.thumbnail(workspace, 'icon.png', 96);
    expect(second.bytes.length).toBeGreaterThan(0);
    const meta = await sharp(second.bytes).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBeLessThanOrEqual(96);
  });

  it('rejectsThumbnailForNonImagePaths', async () => {
    const dir = useTmpDir('mao-ws-thumb-');
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'note.txt'), 'hello');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    await expect(service.thumbnail(workspace, 'note.txt', 160)).rejects.toThrow(/仅支持图片缩略图/);
    await expect(service.thumbnail(workspace, 'missing.png', 160)).rejects.toThrow(/文件不存在/);
  });

  it('rejectsBinaryTextRead', async () => {
    const dir = useTmpDir('mao-ws-');
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'binary.bin'), Buffer.from([0x00, 0x01, 0x02, 0xFF]));
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    await expect(service.readFile(workspace, 'binary.bin', 0, 1)).rejects.toThrow(/二进制文件/);
  });

  it('downloadReturnsFileInfo', async () => {
    const dir = useTmpDir('mao-ws-');
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'hello.txt'), 'hello');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    const result = service.downloadFile(workspace, 'hello.txt');
    expect(result.fileName).toBe('hello.txt');
    expect(result.size).toBe(5);
    expect(readFileSync(result.path, 'utf8')).toBe('hello');
  });

  it('pdfPreviewValidatesMagicAndSandbox', async () => {
    const dir = useTmpDir('mao-pdf-');
    const workspace = join(dir, 'sessions/1');
    mkdirSync(join(workspace, 'docs'), { recursive: true });
    const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
    writeFileSync(join(workspace, 'docs', 'manual.pdf'), pdf);
    const service = new WorkspaceBrowseService(new PathSandbox(join(dir, 'default')));
    const result = service.readPdfFile(workspace, 'docs/manual.pdf');
    expect(result.fileName).toBe('manual.pdf');
    expect(result.size).toBe(pdf.length);

    const bom = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), pdf]);
    writeFileSync(join(workspace, 'bom.pdf'), bom);
    expect(service.readPdfFile(workspace, 'bom.pdf').fileName).toBe('bom.pdf');

    writeFileSync(join(workspace, 'notes.txt'), pdf);
    expect(() => service.readPdfFile(workspace, 'notes.txt')).toThrow(/仅支持预览 \.pdf 文件/);
    writeFileSync(join(workspace, 'fake.pdf'), 'hello world, not a pdf');
    expect(() => service.readPdfFile(workspace, 'fake.pdf')).toThrow(/不是有效的 PDF/);
    writeFileSync(join(workspace, 'empty.pdf'), Buffer.alloc(0));
    expect(() => service.readPdfFile(workspace, 'empty.pdf')).toThrow(/不是有效的 PDF/);
    expect(() => service.readPdfFile(workspace, 'missing.pdf')).toThrow(/文件不存在/);
    // 越界收口（§5.9）：相对穿越与工作区外绝对路径一律拒绝
    writeFileSync(join(dir, 'sessions', 'outside.pdf'), pdf);
    expect(() => service.readPdfFile(workspace, '../outside.pdf')).toThrow(/路径访问被拒绝/);
    const absOutside = join(dir, 'sessions', 'outside-abs.pdf');
    writeFileSync(absOutside, pdf);
    expect(() => service.readPdfFile(workspace, absOutside)).toThrow(/路径访问被拒绝/);

    // 工作区内绝对路径不受影响
    const abs = join(workspace, 'abs.pdf');
    writeFileSync(abs, pdf);
    expect(service.readPdfFile(workspace, abs).fileName).toBe('abs.pdf');
  });

  it('rejectsSymlinkPointingOutsideSandbox', async () => {
    const dir = useTmpDir('mao-link-');
    const workspace = join(dir, 'sessions/8');
    mkdirSync(workspace, { recursive: true });
    const outside = join(dir, 'outside-link-target.pdf');
    writeFileSync(outside, Buffer.from('%PDF-1.4\n%%EOF\n'));
    symlinkSync(outside, join(workspace, 'link.pdf'));
    const service = new WorkspaceBrowseService(new PathSandbox(join(dir, 'default')));
    // 收紧后符号链接逃逸在路径解析阶段即被拒绝（严格 resolve + realpath，§5.9）
    expect(() => service.readPdfFile(workspace, 'link.pdf')).toThrow(/路径访问被拒绝/);
  });

  it('zipIncludesNestedDirsAndSkipsSymlinks', async () => {
    const dir = useTmpDir('mao-zip-');
    const workspace = join(dir, 'workspace');
    mkdirSync(join(workspace, 'dir', 'sub'), { recursive: true });
    writeFileSync(join(workspace, 'dir', 'a.txt'), 'a');
    writeFileSync(join(workspace, 'dir', 'sub', 'b.txt'), 'b');
    writeFileSync(join(workspace, 'root.txt'), 'root');
    const outside = join(dir, 'outside-secret.txt');
    writeFileSync(outside, 'secret');
    symlinkSync(outside, join(workspace, 'link.txt'));
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    const result = await service.zipDirectory(workspace, '.');
    expect(result.fileName).toBe('workspace.zip');
    const names = listZipEntries(result.zipPath);
    expect(names).toEqual(expect.arrayContaining(['workspace/root.txt', 'workspace/dir/a.txt']));
    expect(names.some((n) => n.includes('link.txt'))).toBe(false);
  });

  it('workspaceZipRejectsOversizedDirectory', async () => {
    const dir = useTmpDir('mao-zip-');
    const workspace = join(dir, 'workspace');
    mkdirSync(join(workspace, 'sub'), { recursive: true });
    writeFileSync(join(workspace, 'sub', 'big.bin'), Buffer.alloc(1024));
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    service.setMaxZipBytes(512);
    await expect(service.zipDirectory(workspace, 'sub')).rejects.toThrow(/目录过大/);
  });

  it('zipEntriesPacksMixedFilesAndDirsFlat', async () => {
    const dir = useTmpDir('mao-zip-');
    const workspace = join(dir, 'workspace');
    mkdirSync(join(workspace, 'docs', 'inner'), { recursive: true });
    writeFileSync(join(workspace, 'a.txt'), 'alpha');
    writeFileSync(join(workspace, 'docs', 'guide.md'), 'guide');
    writeFileSync(join(workspace, 'docs', 'inner', 'deep.txt'), 'deep');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    const result = await service.zipEntries(workspace, ['a.txt', 'docs']);
    const names = listZipEntries(result.zipPath);
    // 平铺：选中文件在 zip 根；目录子树挂在目录名下（与 Finder「压缩 N 个项目」一致）
    expect(names).toContain('a.txt');
    expect(names).toContain('docs/');
    expect(names).toContain('docs/guide.md');
    expect(names).toContain('docs/inner/deep.txt');
    expect(names.some((n) => n.startsWith('workspace/'))).toBe(false);
  });

  it('zipEntriesRejectsSymlinkEntry', async () => {
    const dir = useTmpDir('mao-zip-');
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'a.txt'), 'a');
    symlinkSync(join(workspace, 'a.txt'), join(workspace, 'link.txt'));
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    await expect(service.zipEntries(workspace, ['link.txt'])).rejects.toThrow(/不是普通文件/);
  });

  it('zipEntriesSkipsSymlinksInsideDirs', async () => {
    const dir = useTmpDir('mao-zip-');
    const workspace = join(dir, 'workspace');
    mkdirSync(join(workspace, 'docs'), { recursive: true });
    writeFileSync(join(workspace, 'docs', 'guide.md'), 'guide');
    const outside = join(dir, 'outside-secret.txt');
    writeFileSync(outside, 'secret');
    symlinkSync(outside, join(workspace, 'docs', 'link.txt'));
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    const result = await service.zipEntries(workspace, ['docs']);
    const names = listZipEntries(result.zipPath);
    expect(names).toContain('docs/guide.md');
    expect(names.some((n) => n.includes('link.txt'))).toBe(false);
  });

  it('zipEntriesRejectsEscapeAndMissing', async () => {
    const dir = useTmpDir('mao-zip-');
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'a.txt'), 'a');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    await expect(service.zipEntries(workspace, ['../outside.txt'])).rejects.toThrow(/路径访问被拒绝/);
    await expect(service.zipEntries(workspace, ['missing.txt'])).rejects.toThrow(/文件不存在/);
  });

  it('zipEntriesDedupsAndRejectsInvalid', async () => {
    const dir = useTmpDir('mao-zip-');
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'a.txt'), 'a');
    writeFileSync(join(workspace, 'b.txt'), 'b');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    // 非数组 → PARAM_MISSING；空数组 / 全空白 → PARAM_INVALID
    await expect(service.zipEntries(workspace, undefined)).rejects.toThrow(/缺少必要参数/);
    await expect(service.zipEntries(workspace, 'a.txt' as unknown as string[])).rejects.toThrow(/缺少必要参数/);
    await expect(service.zipEntries(workspace, [])).rejects.toThrow(/下载目标不能为空/);
    await expect(service.zipEntries(workspace, ['   '])).rejects.toThrow(/文件路径不能为空/);
    // 重复路径去重，只打包一份
    const result = await service.zipEntries(workspace, ['a.txt', 'a.txt', 'b.txt']);
    const names = listZipEntries(result.zipPath);
    expect(names.filter((n) => n === 'a.txt')).toHaveLength(1);
    expect(names.filter((n) => n === 'b.txt')).toHaveLength(1);
  });

  it('zipEntriesSkipsNestedAndDedupsResolved', async () => {
    const dir = useTmpDir('mao-zip-');
    const workspace = join(dir, 'workspace');
    mkdirSync(join(workspace, 'docs'), { recursive: true });
    writeFileSync(join(workspace, 'docs', 'guide.md'), 'guide');
    writeFileSync(join(workspace, 'a.txt'), 'a');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    // 目录 + 其子文件（子树包含跳过）；./a 与 a（解析后同路径去重）
    const result = await service.zipEntries(workspace, ['docs', 'docs/guide.md', './a.txt', 'a.txt']);
    const names = listZipEntries(result.zipPath);
    expect(names.filter((n) => n === 'docs/guide.md')).toHaveLength(1);
    expect(names.filter((n) => n === 'a.txt')).toHaveLength(1);
    expect(names).toContain('docs/');
  });

  it('zipEntriesRejectsDuplicateRootNames', async () => {
    const dir = useTmpDir('mao-zip-');
    const workspace = join(dir, 'workspace');
    mkdirSync(join(workspace, 'dir1'), { recursive: true });
    mkdirSync(join(workspace, 'dir2'), { recursive: true });
    writeFileSync(join(workspace, 'dir1', 'same.txt'), '1');
    writeFileSync(join(workspace, 'dir2', 'same.txt'), '2');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    // 跨目录同名条目无法平铺，显式拒绝（UI 同目录选区不会触发）
    await expect(service.zipEntries(workspace, ['dir1/same.txt', 'dir2/same.txt'])).rejects.toThrow(/重名/);
  });

  it('zipEntriesRejectsTooManyEntries', async () => {
    const dir = useTmpDir('mao-zip-');
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'a.txt'), 'a');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    const many = Array.from({ length: 1001 }, (_, i) => `f${i}.txt`);
    await expect(service.zipEntries(workspace, many)).rejects.toThrow(/选中条目过多/);
  });

  it('workspaceEntriesZipRejectsOversized', async () => {
    const dir = useTmpDir('mao-zip-');
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'big.bin'), Buffer.alloc(1024));
    writeFileSync(join(workspace, 'small.txt'), 's');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    service.setMaxZipBytes(512);
    await expect(service.zipEntries(workspace, ['big.bin', 'small.txt'])).rejects.toThrow(/所选内容过大/);
  });

  it('zipEntriesNamesAfterWorkspaceWithTimestamp', async () => {
    const dir = useTmpDir('mao-zip-');
    const workspace = join(dir, 'ws');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'a.txt'), 'a');
    const service = new WorkspaceBrowseService(new PathSandbox(workspace));
    const result = await service.zipEntries(workspace, ['a.txt']);
    expect(result.fileName).toMatch(/^ws-\d{8}-\d{4}\.zip$/);
  });
});

describe('GitWriteOperationService helpers', () => {
  it('sensitiveFileRulesCoverCredentialsAndKeys', () => {
    expect(isSensitive('.env.production')).toBe(true);
    expect(isSensitive('cert/client.pem')).toBe(true);
    expect(isSensitive('keys/id_ed25519.backup')).toBe(true);
    expect(isSensitive('config/api-token.json')).toBe(true);
    expect(isSensitive('src/tokenizer.java')).toBe(true);
    expect(isSensitive('src/Main.java')).toBe(false);
  });

  it('envVarNameForDomainReplacesDotsAndDashes', () => {
    expect(envVarNameForDomain('git.example.com')).toBe('GIT_TOKEN_git_example_com');
  });

  it.skipIf(process.platform === 'win32')('askpassScriptIsValidAndReturnsConfiguredToken', async () => {
    const dir = useTmpDir('mao-askpass-');
    const script = join(dir, 'git-askpass.sh');
    writeSync(script, ASKPASS);
    chmodSync(script, 0o700);
    const syntax = spawnSync('bash', ['-n', script]);
    expect(syntax.status).toBe(0);
    const username = spawnSync('bash', [script, "Username for 'https://git.example.com':"], { encoding: 'utf8' });
    expect(username.stdout.trim()).toBe('oauth2');
    const password = spawnSync('bash', [script, "Password for 'https://oauth2@git.example.com':"], {
      encoding: 'utf8',
      env: { ...process.env, GIT_TOKEN_git_example_com: 'secret-token' },
    });
    expect(password.stdout.trim()).toBe('secret-token');
  });
});

describe('GitCommitMessageService', () => {
  it('retriesInvalidFormatAndRecordsBothCalls', async () => {
    const usage = { record: vi.fn() } as unknown as LlmUsageService;
    let calls = 0;
    const adapter = {
      chat: vi.fn(async () => {
        const content = calls++ === 0 ? 'not conventional' : 'fix(git): 修复提交操作\n\n- 增加安全校验';
        return {
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          choices: [{ message: { role: 'assistant', content } }],
        };
      }),
    };
    const harness = { resolveModel: vi.fn(async () => ({ id: 9, name: 'test', modelId: 'test' })) };
    const service = new GitCommitMessageService(adapter, harness, usage, { getValue: vi.fn(async () => '') });
    const result = await service.generate(
      { id: 2, userId: 1, modelId: 9 },
      { files: [{ path: 'src/A.java', changeType: 'MODIFIED', insertions: 1, deletions: 0, diff: 'diff' }], diffBytes: 4 },
    );
    expect(result.title).toBe('fix(git): 修复提交操作');
    expect(adapter.chat).toHaveBeenCalledTimes(2);
    expect(usage.record).toHaveBeenCalledTimes(2);
  });

  it('cancelsTheUnderlyingLlmCallWhenCommitMessageGenerationTimesOut', async () => {
    vi.useFakeTimers();
    try {
      let cancelFlag: { get(): boolean } | null | undefined;
      const adapter = {
        chat: vi.fn((_request, _config, flag) => {
          cancelFlag = flag;
          return new Promise(() => undefined);
        }),
      };
      const service = new GitCommitMessageService(
        adapter,
        { resolveModel: vi.fn(async () => ({ id: 9, name: 'test', modelId: 'test' })) },
        { record: vi.fn() } as unknown as LlmUsageService,
        { getValue: vi.fn(async () => '') },
      );
      const result = service.generate(
        { id: 2, userId: 1, modelId: 9 },
        { files: [{ path: 'src/A.java', changeType: 'MODIFIED', insertions: 1, deletions: 0, diff: 'diff' }], diffBytes: 4 },
      );
      const rejection = expect(result).rejects.toThrow(/超时/);
      await vi.advanceTimersByTimeAsync(60_000);
      await rejection;
      expect(cancelFlag?.get()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejectsSensitiveDiffAndOversizeInput', () => {
    const service = new GitCommitMessageService({ chat: vi.fn() }, { resolveModel: vi.fn() }, { record: vi.fn() } as unknown as LlmUsageService, { getValue: vi.fn(async () => '') });
    expect(() => service.validateInput({
      files: [{ path: '.env', changeType: 'MODIFIED', insertions: 1, deletions: 0, diff: 'password=x', sensitive: true }],
      diffBytes: Buffer.byteLength('password=x'),
    })).toThrow(/敏感/);
  });

  it('promptContainsOnlyStructuredChangesAndNoTools', async () => {
    const adapter = {
      chat: vi.fn(async () => ({
        choices: [{ message: { role: 'assistant', content: 'feat(api): 增加接口\n\n- 增加本地活动记录接口' } }],
      })),
    };
    const service = new GitCommitMessageService(
      adapter,
      { resolveModel: vi.fn(async () => ({ id: 9, name: 'test', modelId: 'test' })) },
      { record: vi.fn() } as unknown as LlmUsageService,
      { getValue: vi.fn(async () => '') },
    );
    await service.generate(
      { id: 2, userId: 1, modelId: 9 },
      { files: [{ path: 'src/A.java', changeType: 'MODIFIED', insertions: 1, deletions: 0, diff: '+新增' }], diffBytes: Buffer.byteLength('+新增') },
    );
    const request = adapter.chat.mock.calls[0][0];
    expect(request.tools).toEqual([]);
    expect(request.reasoning).toEqual({ effort: 'low' });
    expect(request.thinking).toEqual({ type: 'disabled' });
    expect(request.enableThinking).toBe(false);
    expect(request.messages).toHaveLength(2);
    expect(String(request.messages[1].content)).toContain('src/A.java');
    expect(String(request.messages[1].content)).toContain('+新增');
  });
});

function listZipEntries(zipPath: string): string[] {
  const buf = readFileSync(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip EOCD not found');
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const names: string[] = [];
  let p = cdOffset;
  const end = cdOffset + cdSize;
  while (p + 46 <= end) {
    if (buf[p] !== 0x50 || buf[p + 1] !== 0x4b || buf[p + 2] !== 0x01 || buf[p + 3] !== 0x02) break;
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    names.push(buf.subarray(p + 46, p + 46 + nameLen).toString('utf8'));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}
