import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import {
  AgentRoleVisibilityService,
  normalizeVisibleRoleIds,
} from './agent-role-visibility.service.js';
import type { Agent } from './types.js';

function agent(overrides: Partial<Agent> = {}): Agent {
  return { id: 1, name: 'A', systemPrompt: 'p', enabled: 1, clientVisible: 1, ...overrides };
}

function makeService(options: {
  rows?: Array<{ agentId: number; roleId: number; roleName: string }>;
  userRoles?: Array<{ id: number }>;
  activeRoles?: Array<{ id: number; name: string; code: string }>;
} = {}) {
  const repo = {
    listActiveRowsByAgentIds: vi.fn(async (ids: number[]) => (options.rows ?? []).filter((row) => ids.includes(row.agentId))),
    listActiveRoleIds: vi.fn(async (agentId: number) => (options.rows ?? []).filter((row) => row.agentId === agentId).map((row) => row.roleId)),
    replace: vi.fn(),
    listRestrictedAgentsForRole: vi.fn(async () => []),
    listActiveRoles: vi.fn(async () => options.activeRoles ?? []),
    findActiveRolesByIds: vi.fn(async (ids: number[]) => (options.activeRoles ?? []).filter((role) => ids.includes(role.id))),
    deleteByAgentId: vi.fn(),
    deleteByRoleId: vi.fn(),
  };
  const service = new AgentRoleVisibilityService(repo as never, {
    getUserRoles: vi.fn(async () => options.userRoles ?? []),
  });
  return { service, repo };
}

describe('normalizeVisibleRoleIds', () => {
  it('creates as empty when omitted and keeps omitted updates', () => {
    expect(normalizeVisibleRoleIds(undefined, { required: true })).toEqual([]);
    expect(normalizeVisibleRoleIds(undefined, { required: false })).toBeUndefined();
  });

  it('rejects null and non-arrays', () => {
    expect(() => normalizeVisibleRoleIds(null, { required: false })).toThrow(BusinessException);
    expect(() => normalizeVisibleRoleIds('1,2', { required: false })).toThrow(BusinessException);
  });
});

describe('AgentRoleVisibilityService', () => {
  it('treats agents without active rows as visible to everyone', async () => {
    const { service } = makeService({ userRoles: [{ id: 9 }] });
    expect(await service.isAgentVisibleToUser(7, agent())).toBe(true);
  });

  it('requires any matching role and ignores disabled or client-hidden agents', async () => {
    const { service } = makeService({
      rows: [{ agentId: 1, roleId: 3, roleName: '财务' }],
      userRoles: [{ id: 3 }, { id: 4 }],
    });
    expect(await service.isAgentVisibleToUser(7, agent())).toBe(true);
    expect(await service.isAgentVisibleToUser(7, agent({ enabled: 0 }))).toBe(false);
    expect(await service.isAgentVisibleToUser(7, agent({ clientVisible: 0 }))).toBe(false);
  });

  it('hides restricted agents from users without matching roles', async () => {
    const { service } = makeService({
      rows: [{ agentId: 1, roleId: 3, roleName: '财务' }],
      userRoles: [{ id: 8 }],
    });
    expect(await service.isAgentVisibleToUser(7, agent())).toBe(false);
    expect(await service.filterAgentsForClient(7, [agent(), agent({ id: 2, name: 'B' })])).toEqual([
      agent({ id: 2, name: 'B' }),
    ]);
  });

  it('rejects unknown role ids on write', async () => {
    const { service } = makeService({ activeRoles: [{ id: 3, name: '财务', code: 'FIN' }] });
    await expect(service.assertRolesExist([3, 9])).rejects.toBeInstanceOf(BusinessException);
  });
});
