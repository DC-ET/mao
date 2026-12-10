import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import type { JwtService } from '../crypto/jwt.service.js';
import { assertSafeFileName, commitOrder, ReleaseService } from './release.service.js';
import { registerReleaseRoutes, type ReleaseRouteDeps } from './release.routes.js';

const tempRoots: string[] = [];

function makeService(): { service: ReleaseService; releases: string; staging: string } {
  const root = mkdtempSync(join(tmpdir(), 'mao-release-'));
  tempRoots.push(root);
  const releases = join(root, 'uploads', 'releases');
  const staging = join(root, 'releases-staging');
  return { service: new ReleaseService(releases, staging), releases, staging };
}

async function stage(service: ReleaseService, token: string, name: string, content: Buffer | string) {
  return service.stageFile(token, name, Readable.from([Buffer.from(content)]));
}

function sha512Base64(content: Buffer | string): string {
  return createHash('sha512').update(Buffer.from(content)).digest('base64');
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('release.service', () => {
  it('commitOrder 把更新清单排在最后（manifest-last）', () => {
    expect(commitOrder(['latest-mac.yml', 'b.zip', 'a.dmg', 'android-latest.json'])).toEqual([
      'a.dmg', 'b.zip', 'android-latest.json', 'latest-mac.yml',
    ]);
  });

  it('assertSafeFileName 拒绝路径穿越、隐藏文件与不支持的扩展名', () => {
    expect(assertSafeFileName('Mao-0.0.543-arm64.dmg')).toBe('Mao-0.0.543-arm64.dmg');
    for (const bad of ['../evil.yml', 'a/b.zip', '..\\evil.yml', '.hidden.yml', 'evil.exe.sh', 'a\u0000.yml']) {
      expect(() => assertSafeFileName(bad)).toThrow();
    }
  });

  it('stage → commit：按 sha512/size 校验成功后安装包先落位、清单最后，暂存被清理', async () => {
    const { service, releases, staging } = makeService();
    const zip = Buffer.from('PK fake zip bytes');
    const token = service.createStage();
    await stage(service, token, 'Mao-0.0.543-intel-mac.zip', zip);
    await stage(service, token, 'latest-mac.yml',
      `version: 0.0.543\nfiles:\n  - url: Mao-0.0.543-intel-mac.zip\n    sha512: ${sha512Base64(zip)}\n    size: ${zip.length}\n    arch: x64\n`);

    const result = await service.commit(token);
    expect(result.files).toEqual(['Mao-0.0.543-intel-mac.zip', 'latest-mac.yml']);
    expect(existsSync(join(releases, 'Mao-0.0.543-intel-mac.zip'))).toBe(true);
    expect(existsSync(join(releases, 'latest-mac.yml'))).toBe(true);
    expect(existsSync(join(staging, token))).toBe(false);
  });

  it('commit：sha512 不一致时拒绝并保留 releases 目录不变', async () => {
    const { service, releases } = makeService();
    const zip = Buffer.from('real bytes');
    const token = service.createStage();
    await stage(service, token, 'a.zip', zip);
    await stage(service, token, 'latest.yml',
      `version: 0.0.543\nfiles:\n  - url: a.zip\n    sha512: ${sha512Base64('不同内容')}\n    size: ${zip.length}\n`);
    await expect(service.commit(token)).rejects.toThrow(/sha512/);
    expect(existsSync(join(releases, 'a.zip'))).toBe(false);
    expect(existsSync(join(releases, 'latest.yml'))).toBe(false);
    expect(service.listStaged(token)).toHaveLength(2);
  });

  it('commit：清单引用但未上传的安装包被拒绝', async () => {
    const { service, releases } = makeService();
    const token = service.createStage();
    await stage(service, token, 'android-latest.json',
      JSON.stringify({ versionCode: 44, downloadUrl: 'https://mao.example.com/uploads/releases/mao-android-0.0.543-44.apk' }));
    await expect(service.commit(token)).rejects.toThrow(/未上传/);
    expect(existsSync(join(releases, 'android-latest.json'))).toBe(false);
  });

  it('commit：android-latest.json 的 downloadUrl 取 basename 校验，APK 在批次中则通过', async () => {
    const { service, releases } = makeService();
    const apk = Buffer.from('APK');
    const token = service.createStage();
    await stage(service, token, 'mao-android-0.0.543-44.apk', apk);
    await stage(service, token, 'android-latest.json',
      JSON.stringify({ versionCode: 44, downloadUrl: `https://mao.example.com/uploads/releases/mao-android-0.0.543-44.apk?v=1` }));
    expect((await service.commit(token)).files).toEqual(['mao-android-0.0.543-44.apk', 'android-latest.json']);
    expect(existsSync(join(releases, 'mao-android-0.0.543-44.apk'))).toBe(true);
  });

  it('commit：清单引用的安装包已在线且 sha512 / size 一致时，只上传清单也能发布', async () => {
    const { service, releases } = makeService();
    const zip = Buffer.from('already published bytes');
    writeFileSync(join(releases, 'Mao-0.0.545-intel-mac.zip'), zip);
    const token = service.createStage();
    await stage(service, token, 'latest-mac.yml',
      `version: 0.0.545\nfiles:\n  - url: Mao-0.0.545-intel-mac.zip\n    sha512: ${sha512Base64(zip)}\n    size: ${zip.length}\n`);

    expect((await service.commit(token)).files).toEqual(['latest-mac.yml']);
    expect(existsSync(join(releases, 'Mao-0.0.545-intel-mac.zip'))).toBe(true);
  });

  it('commit：已在线同名文件内容与清单不一致时仍拒绝', async () => {
    const { service, releases } = makeService();
    writeFileSync(join(releases, 'Mao-0.0.545-intel-mac.zip'), 'stale bytes');
    const token = service.createStage();
    await stage(service, token, 'latest-mac.yml',
      `version: 0.0.545\nfiles:\n  - url: Mao-0.0.545-intel-mac.zip\n    sha512: ${sha512Base64('fresh bytes')}\n    size: ${Buffer.byteLength('fresh bytes')}\n`);

    await expect(service.commit(token)).rejects.toThrow(/不一致/);
    expect(existsSync(join(releases, 'latest-mac.yml'))).toBe(false);
  });

  it('commit：清单内路径穿越引用被拒绝', async () => {
    const { service } = makeService();
    const token = service.createStage();
    await stage(service, token, 'latest.yml',
      'version: 0.0.543\nfiles:\n  - url: ../../etc/passwd\n    sha512: xxx\n');
    await expect(service.commit(token)).rejects.toThrow(/非法文件名/);
  });

  it('list 返回大小、时间戳与公开 URL；remove 拒绝删除仍被清单引用的文件', async () => {
    const { service, releases } = makeService();
    const zip = Buffer.from('zip');
    writeFileSync(join(releases, 'a.zip'), zip);
    writeFileSync(join(releases, 'latest.yml'),
      `version: 0.0.543\nfiles:\n  - url: a.zip\n    sha512: ${sha512Base64(zip)}\n    size: ${zip.length}\n`);
    const list = service.list();
    expect(list.map((f) => f.name)).toEqual(['a.zip', 'latest.yml']);
    expect(list[0]!.url).toBe('/uploads/releases/a.zip');
    expect(list[0]!.size).toBe(zip.length);
    expect(() => service.remove('a.zip')).toThrow(/仍被/);
    expect(() => service.remove('latest.yml')).not.toThrow();
    expect(existsSync(join(releases, 'latest.yml'))).toBe(false);
  });

  it('cancelStage 丢弃暂存会话', async () => {
    const { service, staging } = makeService();
    const token = service.createStage();
    await stage(service, token, 'a.zip', Buffer.from('x'));
    service.cancelStage(token);
    expect(existsSync(join(staging, token))).toBe(false);
  });
});

function makeDeps(over: Partial<ReleaseRouteDeps> = {}) {
  const calls: Record<string, unknown[][]> = {};
  const release = {
    list: vi.fn(() => [{ name: 'a.zip', size: 3, mtime: 1, url: '/uploads/releases/a.zip' }]),
    createStage: vi.fn(() => 'token123'),
    stageFile: vi.fn(async (_token: string, _name: string, body: Readable) => {
      for await (const _chunk of body) { /* drain */ }
      return { name: 'a.yml', size: 3, sha512: 'abc' };
    }),
    listStaged: vi.fn(() => [{ name: 'a.yml', size: 3, sha512: 'abc' }]),
    commit: vi.fn(() => ({ files: ['a.yml'] })),
    cancelStage: vi.fn(() => undefined),
    remove: vi.fn(() => undefined),
  };
  return {
    deps: {
      jwt: {} as JwtService,
      release: release as unknown as ReleaseService,
      permissionService: { hasPermission: vi.fn(async () => true) },
      ...over,
    },
    calls,
    release,
  };
}

async function app(deps: ReleaseRouteDeps) {
  const fastify = Fastify();
  await fastify.register(multipart);
  fastify.setErrorHandler(handleError);
  fastify.addHook('preHandler', (req, _reply, done) => {
    (req as { userId?: number }).userId = 7;
    done();
  });
  registerReleaseRoutes(fastify, deps);
  await fastify.ready();
  return fastify;
}

function json(response: { body: string }) {
  return JSON.parse(response.body) as { code: number; data?: unknown };
}

describe('release admin routes', () => {
  it('list 透传 service 结果', async () => {
    const { deps } = makeDeps();
    const fastify = await app(deps);
    const response = json(await fastify.inject({ method: 'GET', url: '/v1/admin/releases' }));
    expect(response.code).toBe(0);
    expect(response.data).toMatchObject([{ name: 'a.zip' }]);
    await fastify.close();
  });

  it('stage 逐文件流式暂存并返回 token；commit 透传 token', async () => {
    const { deps, release } = makeDeps();
    const fastify = await app(deps);
    const boundary = '----maotest';
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="a.yml"\r\n`
      + `Content-Type: text/yaml\r\n\r\nversion: 1\r\n--${boundary}--\r\n`;
    const staged = json(await fastify.inject({
      method: 'POST',
      url: '/v1/admin/releases/stage',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    }));
    expect(staged.code).toBe(0);
    expect((staged.data as { token: string }).token).toBe('token123');
    expect(release.stageFile).toHaveBeenCalledTimes(1);

    const committed = json(await fastify.inject({
      method: 'POST', url: '/v1/admin/releases/commit', payload: { token: 'token123' },
    }));
    expect(committed.code).toBe(0);
    expect(release.commit).toHaveBeenCalledWith('token123');
    await fastify.close();
  });

  it('stage 收到非业务错误时返回带真实原因的 3064', async () => {
    const { deps, release } = makeDeps();
    (release.stageFile as ReturnType<typeof vi.fn>).mockImplementation(
      async (_token: string, _name: string, body: Readable) => {
        for await (const _chunk of body) { /* drain */ }
        throw new Error('the request is not multipart');
      },
    );
    const fastify = await app(deps);
    const boundary = '----maotest';
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="a.yml"\r\n\r\nx\r\n--${boundary}--\r\n`;
    const response = json(await fastify.inject({
      method: 'POST',
      url: '/v1/admin/releases/stage',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    }));
    expect(response.code).toBe(3064);
    expect((response as unknown as { message: string }).message).toContain('the request is not multipart');
    await fastify.close();
  });

  it('commit 缺 token 时返回参数错误', async () => {
    const { deps } = makeDeps();
    const fastify = await app(deps);
    const response = json(await fastify.inject({ method: 'POST', url: '/v1/admin/releases/commit', payload: {} }));
    expect(response.code).not.toBe(0);
    await fastify.close();
  });

  it('无 release:write 权限时全部端点 403 + code=1002', async () => {
    const { deps, release } = makeDeps({
      permissionService: { hasPermission: vi.fn(async () => false) },
    });
    const fastify = await app(deps);
    for (const [method, url] of [
      ['GET', '/v1/admin/releases'],
      ['POST', '/v1/admin/releases/commit'],
      ['DELETE', '/v1/admin/releases/a.zip'],
      ['DELETE', '/v1/admin/releases/stage/token123'],
    ] as Array<[string, string]>) {
      const response = json(await fastify.inject({ method: method as 'GET', url }));
      expect(response.code).toBe(1002);
    }
    expect(release.list).not.toHaveBeenCalled();
    expect(release.commit).not.toHaveBeenCalled();
    await fastify.close();
  });
});
