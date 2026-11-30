import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { ErrorCode } from '../common/error-code.js';
import { encryptAesGcmNonNull } from '../crypto/aes-gcm.js';
import { signObsRequest } from '../upload/storage-signer.js';
import { registerSystemSettingRoutes } from './settings.routes.js';
import { SystemSettingService } from './settings.service.js';
import { BROWSER_REPLAY_ARCHIVE_PROBE_KEY } from './settings-test.service.js';
import type { ObsSettings, SystemSetting, SystemSettingRepository } from './types.js';

const SECRET_KEY = 'route-unit-secret';

function fixture(provider: 'oss' | 'obs' = 'oss') {
  const rows = new Map<string, SystemSetting>();
  const put = (key: string, value: string | null, isSecret = 0) => {
    rows.set(key, { id: rows.size + 1, settingKey: key, value, category: '运行环境', editable: 1, isSecret });
  };
  put('browserReplay.archive.enabled', 'false');
  put('browserReplay.archive.provider', provider);
  put('browserReplay.archive.bucket', 'saved-archive-bucket');
  put('browserReplay.archive.extraRetentionDays', '90');
  if (provider === 'oss') {
    put('oss.region', 'cn-hangzhou');
    put('oss.accessKeyId', 'ak');
    put('oss.accessKeySecret', encryptAesGcmNonNull('sk', SECRET_KEY), 1);
    put('oss.bucket', 'provider-bucket');
  } else {
    put('obs.endpoint', 'obs.cn-north-4.myhuaweicloud.com');
    put('obs.accessKeyId', 'oak');
    put('obs.accessKeySecret', encryptAesGcmNonNull('osk', SECRET_KEY), 1);
    put('obs.bucket', 'obs-provider-bucket');
  }
  const repo: SystemSettingRepository = {
    list: vi.fn(async () => [...rows.values()]),
    findByKey: vi.fn(async (key: string) => rows.get(key) ?? null),
    updateById: vi.fn(async () => undefined),
    transaction: vi.fn(async (fn) => fn(repo)),
  };
  const service = new SystemSettingService(
    repo,
    { findById: async () => null },
    { findById: async () => null },
    { workspaceRoot: '/workspace', skillsDir: '/skills' },
    SECRET_KEY,
  );
  return { rows, repo, service };
}

async function application(service: SystemSettingService, canWrite = true) {
  const app = Fastify();
  app.setErrorHandler(handleError);
  await app.register(async (api) => {
    api.addHook('preHandler', async (request) => { (request as { userId?: number }).userId = 1; });
    registerSystemSettingRoutes(api, {
      systemSettingService: service,
      permissionService: { hasPermission: vi.fn(async () => canWrite) },
      adminEmailLookup: { findEmailById: async () => 'admin@example.com' },
    });
  }, { prefix: '/api' });
  return app;
}

function stubFetchSequence(responses: Array<{ status: number; body?: string }>) {
  const queue = [...responses];
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
    const next = queue.shift();
    if (!next) throw new Error('unexpected extra fetch');
    const status = next.status;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => next.body ?? '',
    };
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const successResponses = [
  { status: 200 },
  { status: 200, body: 'x' },
  { status: 403 },
  { status: 204 },
];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /v1/system-settings/test/browser-replay-archive', () => {
  it('要求 settings:write，并按 PUT → 签名 GET → 匿名 GET → 签名 DELETE 探测归档前缀', async () => {
    const { service } = fixture();
    const app = await application(service);
    const fetchMock = stubFetchSequence(successResponses);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/system-settings/test/browser-replay-archive',
      payload: { provider: 'oss' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ ok: true });
    const calls = fetchMock.mock.calls;
    expect(calls.map(([, init]) => init?.method)).toEqual(['PUT', 'GET', 'GET', 'DELETE']);
    expect(calls[0][1]?.body).toBe('x');
    expect(String(calls[1][0])).toContain(BROWSER_REPLAY_ARCHIVE_PROBE_KEY);
    expect(new URL(String(calls[2][0])).search).toBe('');
    expect(calls[1][1]?.headers).toBeUndefined();
    expect(calls[2][1]?.headers).toBeUndefined();
    expect(calls[3][1]?.headers).toBeUndefined();
    await app.close();
  });

  it('bucket override 区分 undefined 与空串：未改沿用归档 bucket，清空回落 provider bucket', async () => {
    const { service } = fixture();
    const app = await application(service);
    for (const [payload, expectedHost] of [
      [{ provider: 'oss' }, 'saved-archive-bucket.oss-cn-hangzhou.aliyuncs.com'],
      [{ provider: 'oss', bucket: '' }, 'provider-bucket.oss-cn-hangzhou.aliyuncs.com'],
      [{ provider: 'oss', bucket: ' new-archive-bucket ' }, 'new-archive-bucket.oss-cn-hangzhou.aliyuncs.com'],
    ] as Array<[Record<string, string>, string]>) {
      const fetchMock = stubFetchSequence(successResponses);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/system-settings/test/browser-replay-archive',
        payload,
      });
      expect(res.json().data.ok).toBe(true);
      expect(new URL(String(fetchMock.mock.calls[0][0])).hostname).toBe(expectedHost);
    }
    await app.close();
  });

  it('拒绝非法 provider；无 settings:write 时不发起探针', async () => {
    const { service } = fixture();
    const deniedApp = await application(service, false);
    const deniedFetch = stubFetchSequence(successResponses);
    const denied = await deniedApp.inject({
      method: 'POST',
      url: '/api/v1/system-settings/test/browser-replay-archive',
      payload: { provider: 'oss' },
    });
    expect(denied.statusCode).toBe(403);
    expect(deniedFetch).not.toHaveBeenCalled();
    await deniedApp.close();

    const app = await application(service);
    const fetchMock = stubFetchSequence(successResponses);
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v1/system-settings/test/browser-replay-archive',
      payload: { provider: 's3' },
    });
    expect(invalid.json().code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(fetchMock).not.toHaveBeenCalled();
    await app.close();
  });

  it('DELETE 失败返回清理警告但保留成功结论', async () => {
    const { service } = fixture();
    const app = await application(service);
    stubFetchSequence([
      { status: 200 },
      { status: 200, body: 'x' },
      { status: 403 },
      { status: 403, body: 'denied' },
    ]);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/system-settings/test/browser-replay-archive',
      payload: { provider: 'oss' },
    });
    expect(res.json().data.ok).toBe(true);
    expect(res.json().data.cleanupWarning).toContain('清理失败（HTTP 403）');
    await app.close();
  });

  it('OBS 签名 GET/DELETE 使用空 contentType，不复用附件探针的 text/plain 回退', async () => {
    const { service } = fixture('obs');
    const app = await application(service);
    const now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const fetchMock = stubFetchSequence(successResponses);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/system-settings/test/browser-replay-archive',
      payload: { provider: 'obs', bucket: 'obs-archive-bucket' },
    });
    expect(res.json().data.ok).toBe(true);
    const cfg: ObsSettings = {
      endpoint: 'obs.cn-north-4.myhuaweicloud.com',
      accessKeyId: 'oak',
      accessKeySecret: 'osk',
      bucket: 'obs-archive-bucket',
    };
    expect(fetchMock.mock.calls[1][0]).toBe(signObsRequest(cfg, 'GET', BROWSER_REPLAY_ARCHIVE_PROBE_KEY, 60, now, '').uploadUrl);
    expect(fetchMock.mock.calls[3][0]).toBe(signObsRequest(cfg, 'DELETE', BROWSER_REPLAY_ARCHIVE_PROBE_KEY, 60, now, '').uploadUrl);
    await app.close();
  });
});
