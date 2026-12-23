import { describe, expect, it, vi } from 'vitest';
import {
  MysqlAgentExperienceRepository,
  MysqlAgentRepository,
  MysqlAgentSuggestedQuestionRepository,
} from './agent.repository.js';
import { MysqlUserRepository } from '../user/user.repository.js';
import { MysqlLlmModelRepository } from '../model/model.repository.js';
import {
  MysqlPermissionRepository,
  MysqlRolePermissionRepository,
  MysqlRoleRepository,
  MysqlUserRoleRepository,
} from '../permission/permission.repository.js';

function mockDb(queryOne: unknown = { id: 1 }, query: unknown[] = [{ id: 1 }]) {
  return {
    transaction: vi.fn(async (fn: (db: unknown) => Promise<unknown>) => fn(mockDb(queryOne, query))),
    query: vi.fn(async () => query),
    queryOne: vi.fn(async () => queryOne),
    execute: vi.fn(async () => ({ affectedRows: 1, insertId: 1 })),
    insert: vi.fn(async () => 5),
    updateById: vi.fn(async () => undefined),
  };
}

describe('MysqlAgentRepository', () => {
  it('writes avatarUrl on insert and update including explicit clearing', async () => {
    const db = mockDb({ id: 5, name: 'A', systemPrompt: 'p' });
    db.transaction.mockImplementation(async (fn) => fn(db));
    const repo = new MysqlAgentRepository(db as never);
    const avatarUrl = '/uploads/12345678-1234-1234-1234-123456789abc.png';
    const agent = { id: 5, name: 'A', systemPrompt: 'p', avatarUrl };
    await repo.insert(agent);
    expect(db.insert).toHaveBeenCalledWith('agent', expect.objectContaining({ avatarUrl }));
    await repo.updateById(agent, 7, false);
    expect(db.updateById).toHaveBeenCalledWith('agent', 5, expect.objectContaining({ avatarUrl }));
    await repo.updateById({ ...agent, avatarUrl: null }, 7, false);
    expect(db.updateById).toHaveBeenLastCalledWith('agent', 5, expect.objectContaining({ avatarUrl: null }));
    // 客户端可见性：缺省按 1 落库，显式 0 必须原样写入（否则隐藏动作会被重置）
    expect(db.insert).toHaveBeenCalledWith('agent', expect.objectContaining({ clientVisible: 1 }));
    await repo.updateById({ ...agent, clientVisible: 0 }, 7, false);
    expect(db.updateById).toHaveBeenLastCalledWith('agent', 5, expect.objectContaining({ clientVisible: 0 }));
  });
  it('persists and clears featuredTools on insert/update', async () => {
    const db = mockDb({ id: 5, name: 'A', systemPrompt: 'p' });
    db.transaction.mockImplementation(async (fn) => fn(db));
    const repo = new MysqlAgentRepository(db as never);
    const agent = {
      id: 5, name: 'A', systemPrompt: 'p',
      featuredTools: '["image_generation","text_to_speech"]',
    };
    await repo.insert(agent);
    expect(db.insert).toHaveBeenCalledWith('agent', expect.objectContaining({ featuredTools: agent.featuredTools }));
    await repo.updateById(agent, 7, false);
    expect(db.updateById).toHaveBeenCalledWith('agent', 5, expect.objectContaining({ featuredTools: agent.featuredTools }));
    await repo.updateById({ ...agent, featuredTools: null }, 7, false);
    expect(db.updateById).toHaveBeenLastCalledWith('agent', 5, expect.objectContaining({ featuredTools: null }));
  });
  it('persists imageModelId / audioModelId on insert/update, defaulting to null（2026-11-27 特色工具模型绑定）', async () => {
    const db = mockDb({ id: 5, name: 'A', systemPrompt: 'p' });
    db.transaction.mockImplementation(async (fn) => fn(db));
    const repo = new MysqlAgentRepository(db as never);
    const agent = { id: 5, name: 'A', systemPrompt: 'p', imageModelId: 12, audioModelId: 5 };
    await repo.insert(agent);
    expect(db.insert).toHaveBeenCalledWith('agent', expect.objectContaining({ imageModelId: 12, audioModelId: 5 }));
    await repo.updateById(agent, 7, false);
    expect(db.updateById).toHaveBeenCalledWith('agent', 5, expect.objectContaining({ imageModelId: 12, audioModelId: 5 }));
    // 清空绑定：null 原样落库（跟随类型默认）
    await repo.updateById({ ...agent, imageModelId: null, audioModelId: null }, 7, false);
    expect(db.updateById).toHaveBeenLastCalledWith('agent', 5, expect.objectContaining({ imageModelId: null, audioModelId: null }));
    // 未提供 = NULL（跟随类型默认）
    await repo.insert({ name: 'B', systemPrompt: 'p' });
    expect(db.insert).toHaveBeenCalledWith('agent', expect.objectContaining({ imageModelId: null, audioModelId: null }));
  });
  it('countBindingsByModelId / clearByModelId：反查与清理绑定（模型删除/类型变更用）', async () => {
    const db = mockDb();
    const repo = new MysqlAgentRepository(db as never);

    await repo.countBindingsByModelId(12);
    const countSql = String(db.queryOne.mock.calls.at(-1)?.[0]);
    expect(countSql).toContain('image_model_id = ?');
    expect(countSql).toContain('audio_model_id = ?');
    expect(countSql).toContain('deleted = 0');
    expect(db.queryOne.mock.calls.at(-1)?.[1]).toEqual([12, 12]);

    // 两列分别 UPDATE 置 NULL；返回值为两次 affectedRows 之和（mock 各 1）
    const cleared = await repo.clearByModelId(12);
    expect(cleared).toBe(2);
    const statements = db.execute.mock.calls.map((call) => String(call[0]));
    expect(statements.some((sql) => sql.includes('SET image_model_id = NULL'))).toBe(true);
    expect(statements.some((sql) => sql.includes('SET audio_model_id = NULL'))).toBe(true);
    for (const call of db.execute.mock.calls) {
      expect(String(call[0])).toContain('deleted = 0');
      expect(call[1]).toEqual([12]);
    }
  });
  it('selectGitAllowedDomainsById distinguishes missing row from unconfigured, and keeps [] intact on write', async () => {
    const db = mockDb();
    db.transaction.mockImplementation(async (fn) => fn(db));
    const repo = new MysqlAgentRepository(db as never);

    // 查不到行 = agent id 不存在（故障）：返回 null；SQL 不得带 notDeleted()（软删也要能查到，D1）
    db.query.mockResolvedValueOnce([]);
    expect(await repo.selectGitAllowedDomainsById(9)).toBeNull();
    expect(String(db.query.mock.calls.at(-1)?.[0])).not.toContain('deleted = 0');

    // 行存在、值为 NULL = 未配置：{ domains: null }
    db.query.mockResolvedValueOnce([{ domains: null }]);
    expect(await repo.selectGitAllowedDomainsById(9)).toEqual({ domains: null });

    // 显式禁止 '[]' 与白名单原样返回
    db.query.mockResolvedValueOnce([{ domains: '[]' }]);
    expect(await repo.selectGitAllowedDomainsById(9)).toEqual({ domains: '[]' });
    db.query.mockResolvedValueOnce([{ domains: '["git.acg.team"]' }]);
    expect(await repo.selectGitAllowedDomainsById(9)).toEqual({ domains: '["git.acg.team"]' });

    // 写入：'[]' 不被 ?? null 折叠（三态语义）
    const writeAgent = { id: 5, name: 'A', systemPrompt: 'p', gitAllowedDomains: '[]' };
    await repo.insert(writeAgent);
    expect(db.insert).toHaveBeenCalledWith('agent', expect.objectContaining({ gitAllowedDomains: '[]' }));
    await repo.updateById(writeAgent, 7, false);
    expect(db.updateById).toHaveBeenCalledWith('agent', 5, expect.objectContaining({ gitAllowedDomains: '[]' }));
  });
  it('covers list find insert update delete and experiences', async () => {
    const db = mockDb();
    const repo = new MysqlAgentRepository(db as never);
    await repo.selectList();
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('enabled = 1'), []);
    await repo.selectList('coder');
    expect(db.query).toHaveBeenLastCalledWith(expect.stringContaining('enabled = 1'), ['%coder%']);
    await repo.selectList(null, true);
    expect(String(db.query.mock.calls.at(-1)?.[0])).not.toContain('enabled = 1');
    // 客户端新建会话：只取 client_visible = 1；不带该参数时不追加条件
    await repo.selectList(null, false, true);
    expect(db.query).toHaveBeenLastCalledWith(expect.stringContaining('client_visible = 1'), []);
    await repo.selectList(null, false, false);
    expect(String(db.query.mock.calls.at(-1)?.[0])).not.toContain('client_visible = 1');
    // 未配置筛选（技术方案 2026-11-06）：只取 git_allowed_domains IS NULL
    await repo.selectList(null, false, false, true);
    expect(db.query).toHaveBeenLastCalledWith(expect.stringContaining('git_allowed_domains IS NULL'), []);
    await repo.findDefault();
    expect(db.queryOne).toHaveBeenCalledWith(expect.stringContaining('enabled = 1'));
    await repo.updateEnabled(5, 0);
    expect(db.updateById).toHaveBeenCalledWith('agent', 5, { enabled: 0 });
    await repo.findById(1);
    await repo.selectById(1);
    expect(await repo.findByIds([])).toEqual([]);
    await repo.findByIds([1, 2]);
    await repo.findDefault();
    const agent = { name: 'a', systemPrompt: 'p' };
    expect(await repo.insert(agent as never)).toBe(5);
    await repo.updateById({ id: 5, name: 'a', systemPrompt: 'p' }, 7, true);
    await repo.updateById({ name: 'a', systemPrompt: 'p' }, 7, true);
    await repo.deleteById(5);
    await repo.clearDefaultFlag();
    await repo.listPromptVersions(1);
    const exp = new MysqlAgentExperienceRepository(db as never);
    await exp.listByAgentId(1);
    await exp.listEnabledByAgentId(1);
    await exp.findById(1);
    await exp.insert({ agentId: 1, content: 'c' });
    await exp.updateById({ id: 1, agentId: 1, content: 'c' });
    await exp.deleteById(1);
    await exp.deleteByAgentId(1);
    const sq = new MysqlAgentSuggestedQuestionRepository(db as never);
    await sq.listByAgentId(1);
    await sq.findById(1);
    await sq.insert({ agentId: 1, content: 'q' });
    await sq.updateById({ id: 1, agentId: 1, content: 'q' });
    await sq.deleteById(1);
    await sq.deleteByAgentId(1);
  });
});

describe('MysqlUserRepository', () => {
  it('covers lookups insert update and paging', async () => {
    const db = mockDb({ cnt: 2 }, [{ id: 1, username: 'a' }]);
    const repo = new MysqlUserRepository(db as never);
    await repo.findById(1);
    expect(await repo.findByIds([])).toEqual([]);
    await repo.findByIds([1]);
    await repo.listOptions();
    await repo.findByUsername('a');
    await repo.findByEmail('a@b.c');
    await repo.findByFeishuUserId('f');
    expect(await repo.countByUsername('a')).toBe(2);
    expect(await repo.countByEmailExcept('a@b.c', 1)).toBe(2);
    const user = { username: 'a' };
    expect(await repo.insert(user)).toBe(5);
    await repo.updateById({ id: 5, username: 'a' });
    await repo.updateById({ username: 'a' });
    await repo.updateFields(5, { status: 0 });
    await repo.selectPage(1, 20);
    await repo.selectPage(1, 20, 'ada', 1);
  });
});

describe('MysqlLlmModelRepository', () => {
  it('covers filtered paging and crud', async () => {
    const db = mockDb({ cnt: 1 }, [{ id: 1, name: 'm' }]);
    const repo = new MysqlLlmModelRepository(db as never);
    await repo.selectPage(1, 10, {});
    await repo.selectPage(1, 10, {
      keyword: 'gpt', provider: 'openai', status: 1, supportsVision: 1, isDefault: 1, modelType: 'chat',
    });
    await repo.findById(1);
    await repo.selectById(1);
    expect(await repo.findByIds([])).toEqual([]);
    await repo.findByIds([1]);
    await repo.findDefault();
    await repo.selectDefault();
    await repo.listProviders();
    await repo.listActiveText();
    await repo.findFirstActiveByType('text');
    await repo.countActiveTextExcept(1);
    const model = { name: 'm', provider: 'openai', modelId: 'g' };
    await repo.insert(model as never);
    await repo.updateById({ id: 1, ...model } as never);
    await repo.updateById(model as never);
    await repo.deleteById(1);
    await repo.clearDefaultFlag();
    const sessionModels = new (await import('../model/model.repository.js')).MysqlSessionModelRepository(db as never);
    await sessionModels.reassignModelId(1, 2);
  });
});

describe('permission repositories', () => {
  it('covers role permission and user-role mappers', async () => {
    const db = mockDb({ cnt: 1 }, [{ id: 1 }]);
    const roles = new MysqlRoleRepository(db as never);
    await roles.findById(1);
    await roles.findByCode('ADMIN');
    await roles.findAll();
    expect(await roles.findByIds([])).toEqual([]);
    await roles.findByIds([1, 2]);
    await roles.insert({ name: 'r', code: 'R' });
    await roles.updateById({ id: 1, name: 'r', code: 'R' });

    const txDb = mockDb({ id: 5, code: 'OPS', name: '运营' }, []);
    txDb.transaction.mockImplementation(async (fn) => fn(txDb));
    const deleting = new MysqlRoleRepository(txDb as never);
    expect(await deleting.softDeleteIfNoMembers(5, ['ADMIN', 'USER'])).toBe('deleted');
    const sqls = txDb.execute.mock.calls.map((call) => String(call[0]));
    expect(sqls.some((sql) => sql.includes('DELETE FROM role_permission'))).toBe(true);
    expect(sqls.some((sql) => sql.includes('DELETE FROM role_skill_grant'))).toBe(true);
    expect(sqls.some((sql) => sql.includes('DELETE FROM user_command_role'))).toBe(true);
    expect(sqls.some((sql) => sql.includes('DELETE FROM agent_role_visibility'))).toBe(true);
    expect(txDb.execute).toHaveBeenCalledWith(expect.stringContaining('deleted_token'), [5, 5]);

    txDb.queryOne.mockResolvedValueOnce(null);
    expect(await deleting.softDeleteIfNoMembers(9, ['ADMIN', 'USER'])).toBe('missing');

    txDb.queryOne.mockResolvedValueOnce({ id: 1, code: 'ADMIN', name: '系统管理员' });
    expect(await deleting.softDeleteIfNoMembers(1, ['ADMIN', 'USER'])).toBe('builtin');

    txDb.queryOne.mockResolvedValueOnce({ id: 5, code: 'OPS', name: '运营' });
    txDb.query.mockResolvedValueOnce([{ id: 10 }]);
    expect(await deleting.softDeleteIfNoMembers(5, ['ADMIN', 'USER'])).toBe('has_members');

    const perms = new MysqlPermissionRepository(db as never);
    await perms.findAll();
    await perms.findByIds([1]);
    expect(await perms.findByIds([])).toEqual([]);
    await perms.countByIdsAndCode([1], 'user:read');
    expect(await perms.countByIdsAndCode([], 'x')).toBe(0);

    const rp = new MysqlRolePermissionRepository(db as never);
    await rp.findByRoleId(1);
    await rp.findByRoleIds([1]);
    expect(await rp.findByRoleIds([])).toEqual([]);
    await rp.deleteByRoleId(1);
    await rp.insert({ roleId: 1, permissionId: 2 });

    const ur = new MysqlUserRoleRepository(db as never);
    await ur.findByUserId(1);
    await ur.findByUserIds([1]);
    expect(await ur.findByUserIds([])).toEqual([]);
    await ur.findByRoleId(1);
    await ur.countByRoleId(1);
    await ur.countByUserAndRole(1, 2);
    await ur.deleteByUserId(1);
    await ur.insert({ userId: 1, roleId: 2 });
  });
});
