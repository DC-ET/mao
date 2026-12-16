import { describe, expect, it, vi } from 'vitest';
import { registerCloudApprovalRoutes } from './cloud-approval.routes.js';
import type { CloudApprovalRoutesDeps, CloudApprovalUserModeStore } from './cloud-approval.routes.js';
import type { FastifyInstance } from 'fastify';

/** 极简 Fastify 桩：记录路由与处理函数，直接调用 handler 断言返回。 */
function harness() {
  const routes = new Map<string, (request: unknown, reply: unknown) => Promise<unknown>>();
  const app = {
    get: vi.fn((path: string, handler: (request: unknown, reply: unknown) => Promise<unknown>) => routes.set(`GET ${path}`, handler)),
    put: vi.fn((path: string, handler: (request: unknown, reply: unknown) => Promise<unknown>) => routes.set(`PUT ${path}`, handler)),
    post: vi.fn((path: string, handler: (request: unknown, reply: unknown) => Promise<unknown>) => routes.set(`POST ${path}`, handler)),
  } as unknown as FastifyInstance;
  const reply = {
    status: () => reply,
    header: () => reply,
    // sendOk 发的是 toJacksonJson 字符串：桩里解析回对象，供断言直接读 data
    send: (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v),
    code: () => reply,
  } as unknown;

  const userModeStore: CloudApprovalUserModeStore = {
    readMode: vi.fn(async () => 'INHERIT'),
    updateMode: vi.fn(async (_id: number, mode: string) => mode),
    countForceOnUsers: vi.fn(async () => 0),
  };
  const deps: CloudApprovalRoutesDeps = {
    systemSettingService: {
      getValue: vi.fn(async () => JSON.stringify({ enabled: true, decisionModelId: 7, threshold: 80 })),
      update: vi.fn(async (_key: string, value: string | null | undefined) => ({ settingKey: _key, value })),
    } as never,
    modelLookup: {
      findById: vi.fn(async (id: number) => id === 7
        ? { id: 7, modelType: 'decision', status: 1, authType: 'api_key', deleted: 0, baseUrl: 'https://x', modelId: 'm', apiKey: 'k', name: 'n' }
        : null),
    },
    userModeStore,
    permissionService: { hasPermission: vi.fn(async () => true) },
    settingRepo: { findByKey: vi.fn(async () => null) } as never,
    llmCallService: null,
  };
  registerCloudApprovalRoutes(app, deps);
  return { routes, reply, deps, userModeStore };
}

const request = (body?: unknown, params?: Record<string, string>) => ({ userId: 9, body: body ?? {}, params: params ?? {} });

describe('云端审批路由（三态守卫与策略保存）', () => {
  it('注册全部端点', () => {
    const { routes } = harness();
    expect([...routes.keys()].sort()).toEqual([
      'GET /v1/cloud-approval/default-criteria',
      'GET /v1/cloud-approval/policy',
      'GET /v1/users/:id/cloud-approval',
      'POST /v1/cloud-approval/test',
      'PUT /v1/cloud-approval/policy',
      'PUT /v1/users/:id/cloud-approval',
    ]);
  });

  it('PUT 策略：无模型 + enabled=false + 无 FORCE_ON 用户 → 放行', async () => {
    const { routes, reply, deps } = harness();
    const handler = routes.get('PUT /v1/cloud-approval/policy')!;
    const result = await handler(request({ policy: { enabled: false, threshold: 80, highRiskCriteria: 'H', lowRiskCriteria: 'L' } }), reply) as { data: { policy: { enabled: boolean } } };
    expect(result.data.policy.enabled).toBe(false);
    expect(deps.systemSettingService.update).toHaveBeenCalled();
  });

  it('PUT 策略：enabled=true 无模型拒绝；坏阈值拒绝', async () => {
    const { routes, reply } = harness();
    const handler = routes.get('PUT /v1/cloud-approval/policy')!;
    await expect(handler(request({ policy: { enabled: true, threshold: 80, highRiskCriteria: 'H', lowRiskCriteria: 'L' } }), reply)).rejects.toThrow('决策模型');
    await expect(handler(request({ policy: { enabled: false, threshold: 999, highRiskCriteria: 'H', lowRiskCriteria: 'L' } }), reply)).rejects.toThrow('0-100');
  });

  it('PUT 策略：清空模型但残留 FORCE_ON 用户拒绝', async () => {
    const { routes, reply, userModeStore } = harness();
    (userModeStore.countForceOnUsers as ReturnType<typeof vi.fn>).mockResolvedValue(3);
    const handler = routes.get('PUT /v1/cloud-approval/policy')!;
    await expect(handler(request({ policy: { enabled: false, threshold: 80, highRiskCriteria: 'H', lowRiskCriteria: 'L' } }), reply)).rejects.toThrow('强制开启');
  });

  it('PUT 用户三态：全局有可用模型时 FORCE_ON 放行', async () => {
    const { routes, reply, userModeStore } = harness();
    const handler = routes.get('PUT /v1/users/:id/cloud-approval')!;
    const saved = await handler(request({ mode: 'FORCE_ON' }, { id: '5' }), reply) as { data: { mode: string } };
    expect(saved.data.mode).toBe('FORCE_ON');
    expect(userModeStore.updateMode).toHaveBeenCalledWith(5, 'FORCE_ON');
  });

  it('PUT 用户三态：全局无模型时 FORCE_ON 拒绝', async () => {
    const { routes, reply, deps } = harness();
    (deps.systemSettingService.getValue as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ enabled: true, decisionModelId: null, threshold: 80 }),
    );
    const handler = routes.get('PUT /v1/users/:id/cloud-approval')!;
    await expect(handler(request({ mode: 'FORCE_ON' }, { id: '5' }), reply)).rejects.toThrow('无法强制开启');
  });

  it('PUT 用户三态：INHERIT 放行（不做模型检查）', async () => {
    const { routes, reply, userModeStore, deps } = harness();
    (deps.systemSettingService.getValue as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ enabled: false, decisionModelId: null, threshold: 80 }),
    );
    const handler = routes.get('PUT /v1/users/:id/cloud-approval')!;
    const saved = await handler(request({ mode: 'INHERIT' }, { id: '5' }), reply) as { data: { mode: string } };
    expect(saved.data.mode).toBe('INHERIT');
    expect(userModeStore.updateMode).toHaveBeenCalledWith(5, 'INHERIT');
  });

  it('PUT 用户三态：非法值拒绝', async () => {
    const { routes, reply } = harness();
    const handler = routes.get('PUT /v1/users/:id/cloud-approval')!;
    await expect(handler(request({ mode: 'WHATEVER' }, { id: '5' }), reply)).rejects.toThrow('INHERIT / FORCE_ON / FORCE_OFF');
    await expect(handler(request({}, { id: '5' }), reply)).rejects.toThrow('INHERIT / FORCE_ON / FORCE_OFF');
  });

  it('GET 用户三态：返回 mode 与 effectiveEnabled', async () => {
    const { routes, reply, userModeStore } = harness();
    (userModeStore.readMode as ReturnType<typeof vi.fn>).mockResolvedValue('FORCE_ON');
    const handler = routes.get('GET /v1/users/:id/cloud-approval')!;
    const result = await handler(request(undefined, { id: '5' }), reply) as { data: { mode: string; effectiveEnabled: boolean } };
    expect(result.data.mode).toBe('FORCE_ON');
    expect(result.data.effectiveEnabled).toBe(true);
  });
});
