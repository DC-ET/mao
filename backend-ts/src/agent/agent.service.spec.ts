import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { AgentService } from './agent.service.js';
import type { AgentExperienceService } from './agent-experience.service.js';
import { experienceInputOf } from './agent-experience.service.js';
import type { Agent, AgentRepository } from './types.js';

function agent(id: number, name: string, isDefault: number): Agent {
  return { id, name, systemPrompt: 'p', isDefault };
}

describe('AgentService', () => {
  const agentRepo: AgentRepository = {
    selectList: vi.fn(),
    findById: vi.fn(),
    findDefault: vi.fn(),
    selectGitAllowedDomainsById: vi.fn(),
    insert: vi.fn(async (a) => {
      a.id = a.id ?? 1;
      return a.id;
    }),
    updateById: vi.fn(),
    listPromptVersions: vi.fn(),
    rollbackPrompt: vi.fn(),
    deleteById: vi.fn(),
    updateEnabled: vi.fn(),
    clearDefaultFlag: vi.fn(),
    removeSkillName: vi.fn(),
  };
  const experienceService = {
    syncExperiences: vi.fn(),
    deleteByAgentId: vi.fn(),
    listByAgentId: vi.fn(),
  } as unknown as AgentExperienceService;
  const suggestedQuestionService = {
    syncSuggestedQuestions: vi.fn(),
    deleteByAgentId: vi.fn(),
    listByAgentId: vi.fn(),
  } as never;
  const service = new AgentService(agentRepo, experienceService, suggestedQuestionService);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(agentRepo.insert).mockImplementation(async (a) => {
      a.id = a.id ?? 1;
      return a.id;
    });
  });

  it('persists, preserves and clears avatarUrl; rejects unsafe values before writes', async () => {
    const avatarUrl = '/uploads/12345678-1234-1234-1234-123456789abc.png';
    const created = await service.createAgent(7, 'A', null, 'p', null, null, null, null, null, 0, null, avatarUrl);
    expect(created.avatarUrl).toBe(avatarUrl);
    expect(agentRepo.insert).toHaveBeenCalledWith(expect.objectContaining({ avatarUrl }), expect.any(Function));
    vi.mocked(agentRepo.findById).mockResolvedValue(created);
    expect((await service.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, undefined)).avatarUrl).toBe(avatarUrl);
    expect((await service.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, undefined, null)).avatarUrl).toBeNull();
    expect((await service.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, undefined, avatarUrl)).avatarUrl).toBe(avatarUrl);
    vi.clearAllMocks();
    await expect(service.createAgent(7, 'A', null, 'p', null, null, null, null, null, 1, null, 'javascript:alert(1)')).rejects.toThrow();
    await expect(service.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, undefined, 'https://evil/a.svg')).rejects.toThrow();
    expect(agentRepo.insert).not.toHaveBeenCalled();
    expect(agentRepo.updateById).not.toHaveBeenCalled();
    expect(agentRepo.clearDefaultFlag).not.toHaveBeenCalled();
  });

  it('listsGetsCreatesUpdatesDeletes', async () => {
    const existing = agent(1, 'old', 0);
    vi.mocked(agentRepo.selectList).mockResolvedValue([existing]);
    vi.mocked(agentRepo.findById).mockResolvedValue(existing);

    expect(await service.listAgents(7, 'old')).toEqual([existing]);
    expect(agentRepo.selectList).toHaveBeenCalledWith('old', false, false, false);
    expect(await service.getAgent(1)).toBe(existing);

    const experiences = [experienceInputOf(null, 'tip', 0, true)];
    const created = await service.createAgent(
      7,
      'coder',
      'desc',
      'prompt',
      ['skill-a'],
      [10, 20],
      null,
      experiences,
      null,
      1,
      undefined,
    );
    expect(created.creatorId).toBe(7);
    expect(created.skillNames).toContain('skill-a');
    expect(created.mcpServerIds).toContain('10');
    expect(created.isDefault).toBe(1);
    expect(created.enabled).toBe(1);
    expect(agentRepo.insert).toHaveBeenCalledWith(created, expect.any(Function));
    expect(experienceService.syncExperiences).toHaveBeenCalledWith(created.id, experiences);

    const updated = await service.updateAgent(
      7,
      1,
      'new',
      null,
      'new prompt',
      [],
      [],
      null,
      experiences,
      null,
      0,
      undefined,
    );
    expect(updated.name).toBe('new');
    expect(updated.skillNames).toBeNull();
    expect(updated.mcpServerIds).toBeNull();
    expect(updated.isDefault).toBe(0);
    expect(agentRepo.updateById).toHaveBeenCalledWith(existing, 7, true, expect.any(Function));
    expect(experienceService.syncExperiences).toHaveBeenCalledWith(1, experiences);

    await service.deleteAgent(1);
    expect(experienceService.deleteByAgentId).toHaveBeenCalledWith(1);
    expect(suggestedQuestionService.deleteByAgentId).toHaveBeenCalledWith(1);
    expect(agentRepo.deleteById).toHaveBeenCalledWith(1);
  });

  it('persists, preserves and clears featuredTools', async () => {
    const existing = { ...agent(1, 'old', 0), featuredTools: '["image_generation"]' };
    vi.mocked(agentRepo.findById).mockResolvedValue(existing);

    const create = (featuredTools?: string[] | null) => service.createAgent(
      7, 'A', null, 'p', null, null, null, null, null, 0, null,
      undefined, undefined, undefined, undefined, featuredTools,
    );
    const created = await create(['image_generation', 'text_to_speech']);
    expect(created.featuredTools).toBe('["image_generation","text_to_speech"]');
    expect(await create([])).toBeDefined();
    expect(agentRepo.insert).toHaveBeenLastCalledWith(expect.not.objectContaining({ featuredTools: expect.anything() }), expect.any(Function));

    const update = (featuredTools?: string[] | null) => service.updateAgent(
      7, 1, null, null, null, null, null, null, null, null, null,
      undefined, undefined, undefined, undefined, undefined, featuredTools,
    );
    expect((await update(undefined)).featuredTools).toBe('["image_generation"]');
    expect((await update(['text_to_speech'])).featuredTools).toBe('["text_to_speech"]');
    expect((await update([])).featuredTools).toBeNull();
  });

  it('删除 Agent 时先摘掉限定到该 Agent 的角色授权', async () => {
    const order: string[] = [];
    const cleaner = { deleteByAgentId: vi.fn(async () => { order.push('grants'); }) };
    vi.mocked(agentRepo.deleteById).mockImplementationOnce(async () => { order.push('agent'); });
    vi.mocked(agentRepo.findById).mockResolvedValue(agent(1, 'a', 0));
    const visibilityCleaner = { deleteByAgentId: vi.fn(async () => { order.push('visibility'); }) };
    const withCleaner = new AgentService(
      agentRepo, experienceService, suggestedQuestionService, undefined, undefined, cleaner, visibilityCleaner as never,
    );
    await withCleaner.deleteAgent(1);
    expect(cleaner.deleteByAgentId).toHaveBeenCalledWith(1);
    expect(visibilityCleaner.deleteByAgentId).toHaveBeenCalledWith(1);
    expect(order).toEqual(['grants', 'visibility', 'agent']);
  });

  it('handles prompt versions and rollback', async () => {
    const versions = [{ id: 2, agentId: 1, version: 2, systemPrompt: 'new', operatorId: 7, sourceVersion: null, createdAt: 'now' }];
    vi.mocked(agentRepo.findById).mockResolvedValue(agent(1, 'a', 0));
    vi.mocked(agentRepo.listPromptVersions).mockResolvedValue(versions);
    vi.mocked(agentRepo.rollbackPrompt).mockResolvedValue({ ...agent(1, 'a', 0), systemPrompt: 'new' });
    expect(await service.listPromptVersions(1)).toEqual(versions);
    expect(await service.rollbackPrompt(1, 2, 7)).toMatchObject({ systemPrompt: 'new' });
    await expect(service.rollbackPrompt(1, 0, 7)).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
  });

  it('does not list history for a missing agent', async () => {
    vi.mocked(agentRepo.findById).mockResolvedValue(null);
    await expect(service.listPromptVersions(404)).rejects.toMatchObject({ code: ErrorCode.AGENT_NOT_FOUND.code });
    expect(agentRepo.listPromptVersions).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid rollback version %s', async (version) => {
    await expect(service.rollbackPrompt(1, version, 7)).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    expect(agentRepo.rollbackPrompt).not.toHaveBeenCalled();
  });

  it('marks an omitted prompt as not written', async () => {
    vi.mocked(agentRepo.findById).mockResolvedValue(agent(1, 'a', 0));
    await service.updateAgent(7, 1, 'renamed', null, undefined, null, null, null, null, null, null, undefined);
    expect(agentRepo.updateById).toHaveBeenCalledWith(expect.objectContaining({ name: 'renamed' }), 7, false, expect.any(Function));
  });

  it('get rejects missing agents', async () => {
    vi.mocked(agentRepo.findById).mockResolvedValue(null);
    await expect(service.getAgent(404)).rejects.toBeInstanceOf(BusinessException);
  });

  it('setEnabledRejectsDefaultAndPersistsOthers', async () => {
    vi.mocked(agentRepo.findById).mockResolvedValue(agent(1, 'default', 1));
    await expect(service.setEnabled(1, false)).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    expect(agentRepo.updateEnabled).not.toHaveBeenCalled();

    const plain = agent(2, 'coder', 0);
    vi.mocked(agentRepo.findById).mockResolvedValue(plain);
    expect((await service.setEnabled(2, false)).enabled).toBe(0);
    expect(agentRepo.updateEnabled).toHaveBeenCalledWith(2, 0);
    expect((await service.setEnabled(2, true)).enabled).toBe(1);
    expect(agentRepo.updateEnabled).toHaveBeenCalledWith(2, 1);
  });

  it('updateRejectsMakingDisabledAgentDefault', async () => {
    vi.mocked(agentRepo.findById).mockResolvedValue({ ...agent(2, 'coder', 0), enabled: 0 });
    await expect(
      service.updateAgent(7, 2, null, null, null, null, null, null, null, null, 1, undefined),
    ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    expect(agentRepo.clearDefaultFlag).not.toHaveBeenCalled();
  });

  it('deleteRejectsDefaultAgent', async () => {
    vi.mocked(agentRepo.findById).mockResolvedValue(agent(1, 'default', 1));
    await expect(service.deleteAgent(1)).rejects.toMatchObject({
      code: ErrorCode.AGENT_IS_DEFAULT.code,
    });
  });

  it('requireDefaultAgentThrowsWhenMissing', async () => {
    vi.mocked(agentRepo.findDefault).mockResolvedValue(null);
    await expect(service.requireDefaultAgent()).rejects.toBeInstanceOf(BusinessException);
  });

  describe('defaultModelId', () => {
    const modelLookup = {
      findById: vi.fn(async (id: number) =>
        id === 7 ? { id: 7, status: 1 } : id === 8 ? { id: 8, status: 0 } : null,
      ),
    };
    const serviceWithLookup = new AgentService(agentRepo, experienceService, suggestedQuestionService, modelLookup);

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(agentRepo.findById).mockResolvedValue(agent(1, 'a', 0));
    });

    it('createRejectsMissingOrDisabledModel', async () => {
      await expect(
        serviceWithLookup.createAgent(7, 'a', null, 'p', null, null, null, null, null, 0, 404),
      ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
      await expect(
        serviceWithLookup.createAgent(7, 'a', null, 'p', null, null, null, null, null, 0, 8),
      ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
      expect(agentRepo.insert).not.toHaveBeenCalled();
    });

    it('createAcceptsEnabledModelAndNullClearsOnUpdate', async () => {
      const created = await serviceWithLookup.createAgent(7, 'a', null, 'p', null, null, null, null, null, 0, 7);
      expect(created.defaultModelId).toBe(7);

      await serviceWithLookup.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, null);
      const updated = vi.mocked(agentRepo.updateById).mock.calls.at(-1)![0] as Agent;
      expect(updated.defaultModelId).toBeNull();
    });

    it('updateKeepsValueWhenUndefinedAndValidatesWhenSet', async () => {
      const existing = agent(1, 'a', 0);
      existing.defaultModelId = 7;
      vi.mocked(agentRepo.findById).mockResolvedValue(existing);

      // undefined：不改动
      await serviceWithLookup.updateAgent(7, 1, 'renamed', null, null, null, null, null, null, null, undefined);
      expect(existing.defaultModelId).toBe(7);

      // 非法值：报错且不落库
      await expect(
        serviceWithLookup.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, 404),
      ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
      expect(agentRepo.updateById).toHaveBeenCalledTimes(1);
    });
  });

  describe('featuredModelBinding（imageModelId / audioModelId，2026-11-27）', () => {
    // 12=启用图片模型；5=启用 OpenAI 兼容语音模型；6=协议不兼容语音模型；9=文本模型；停用模型允许绑定
    const modelLookup = {
      findById: vi.fn(async (id: number) => {
        if (id === 12) return { id: 12, status: 1, modelType: 'image', apiProtocol: '' };
        if (id === 5) return { id: 5, status: 1, modelType: 'audio', apiProtocol: '' };
        if (id === 6) return { id: 6, status: 1, modelType: 'audio', apiProtocol: 'anthropic' };
        if (id === 7) return { id: 7, status: 1, modelType: 'audio', apiProtocol: 'openai-speech' };
        if (id === 9) return { id: 9, status: 1, modelType: 'text', apiProtocol: '' };
        if (id === 13) return { id: 13, status: 0, modelType: 'image', apiProtocol: '' };
        return null;
      }),
    };
    const serviceWithLookup = new AgentService(agentRepo, experienceService, suggestedQuestionService, modelLookup);

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(agentRepo.findById).mockResolvedValue(agent(1, 'a', 0));
      vi.mocked(agentRepo.insert).mockImplementation(async (a) => {
        a.id = a.id ?? 1;
        return a.id;
      });
    });

    it('create：绑定合法模型落库；null/未提供存 NULL', async () => {
      const created = await serviceWithLookup.createAgent(
        7, 'a', null, 'p', null, null, null, null, null, 0, null,
        undefined, undefined, undefined, undefined, undefined, 12, 5,
      );
      expect(created.imageModelId).toBe(12);
      expect(created.audioModelId).toBe(5);

      const plain = await serviceWithLookup.createAgent(7, 'b', null, 'p', null, null, null, null, null, 0, null);
      expect(plain.imageModelId ?? null).toBeNull();
      expect(plain.audioModelId ?? null).toBeNull();
    });

    it('create/update：模型不存在、类型不匹配、语音协议不兼容一律 PARAM_INVALID', async () => {
      // 不存在
      await expect(
        serviceWithLookup.createAgent(7, 'a', null, 'p', null, null, null, null, null, 0, null,
          undefined, undefined, undefined, undefined, undefined, 404),
      ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
      // 类型不匹配（图片位传文本模型 / 语音位传图片模型）
      await expect(
        serviceWithLookup.createAgent(7, 'a', null, 'p', null, null, null, null, null, 0, null,
          undefined, undefined, undefined, undefined, undefined, 9),
      ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
      await expect(
        serviceWithLookup.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, undefined,
          undefined, undefined, undefined, undefined, undefined, undefined, 12),
      ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
      // 语音协议不兼容
      await expect(
        serviceWithLookup.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, undefined,
          undefined, undefined, undefined, undefined, undefined, undefined, 6),
      ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
      expect(agentRepo.insert).not.toHaveBeenCalled();
      expect(agentRepo.updateById).not.toHaveBeenCalled();
    });

    it('create/update：允许绑定 openai-speech 语音模型（语音生成双协议）', async () => {
      const created = await serviceWithLookup.createAgent(
        7, 'a', null, 'p', null, null, null, null, null, 0, null,
        undefined, undefined, undefined, undefined, undefined, undefined, 7,
      );
      expect(created.audioModelId).toBe(7);
    });

    it('允许绑定停用模型（保存不报错，运行时 fail-closed）', async () => {
      const created = await serviceWithLookup.createAgent(
        7, 'a', null, 'p', null, null, null, null, null, 0, null,
        undefined, undefined, undefined, undefined, undefined, 13,
      );
      expect(created.imageModelId).toBe(13);
    });

    it('update：undefined 不修改 / null 清空 / 正整数改绑', async () => {
      const existing = { ...agent(1, 'a', 0), imageModelId: 12, audioModelId: 5 };
      vi.mocked(agentRepo.findById).mockResolvedValue(existing);

      // undefined：不改动
      await serviceWithLookup.updateAgent(7, 1, 'renamed', null, null, null, null, null, null, null, null, undefined);
      expect(existing.imageModelId).toBe(12);
      expect(existing.audioModelId).toBe(5);

      // null：清空（跟随类型默认）
      await serviceWithLookup.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, undefined,
        undefined, undefined, undefined, undefined, undefined, null);
      expect(existing.imageModelId).toBeNull();
      expect(existing.audioModelId).toBe(5);

      // 正整数：改绑
      await serviceWithLookup.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, undefined,
        undefined, undefined, undefined, undefined, undefined, undefined, 5);
      expect(existing.audioModelId).toBe(5);
    });

    it('modelLookup 未注入（精简单测装配）时跳过绑定校验', async () => {
      const created = await service.createAgent(
        7, 'a', null, 'p', null, null, null, null, null, 0, null,
        undefined, undefined, undefined, undefined, undefined, 404, 404,
      );
      expect(created.imageModelId).toBe(404);
    });
  });

  describe('client visibility', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(agentRepo.insert).mockImplementation(async (a) => {
        a.id = a.id ?? 1;
        return a.id;
      });
    });

    it('passes clientVisibleOnly through to the repository', async () => {
      vi.mocked(agentRepo.selectList).mockResolvedValue([]);
      await service.listAgents(7, null, false, true);
      expect(agentRepo.selectList).toHaveBeenCalledWith(null, false, true, false);
    });

    it('defaults new agents to visible and persists hidden when requested', async () => {
      const visible = await service.createAgent(7, 'a', null, 'p', null, null, null, null, null, 0, null);
      expect(visible.clientVisible).toBe(1);
      const hidden = await service.createAgent(7, 'b', null, 'p', null, null, null, null, null, 0, null, null, false);
      expect(hidden.clientVisible).toBe(0);
    });

    it('rejects hiding the default agent', async () => {
      vi.mocked(agentRepo.findById).mockResolvedValue({ ...agent(1, 'd', 1), clientVisible: 1 });
      await expect(
        service.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, undefined, undefined, false),
      ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
      expect(agentRepo.updateById).not.toHaveBeenCalled();
    });

    it('rejects making a hidden agent default', async () => {
      vi.mocked(agentRepo.findById).mockResolvedValue({ ...agent(1, 'd', 0), clientVisible: 0 });
      await expect(
        service.updateAgent(7, 1, null, null, null, null, null, null, null, null, 1, undefined),
      ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
      expect(agentRepo.clearDefaultFlag).not.toHaveBeenCalled();
    });

    it('keeps visibility when omitted and persists explicit values', async () => {
      vi.mocked(agentRepo.findById).mockResolvedValue({ ...agent(1, 'a', 0), clientVisible: 0 });
      const updated = await service.updateAgent(7, 1, 'renamed', null, null, null, null, null, null, null, null, undefined);
      expect(updated.clientVisible).toBe(0);

      await service.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, undefined, undefined, true);
      expect(agentRepo.updateById.mock.calls.at(-1)![0]).toMatchObject({ clientVisible: 1 });
    });
  });

  describe('role visibility', () => {
    const roleVisibility = {
      filterAgentsForClient: vi.fn(async (_userId: number, agents: Agent[]) => agents.filter((item) => item.id !== 2)),
      listVisibleRoleIds: vi.fn(async () => [3]),
      replaceVisibleRoles: vi.fn(),
      assertRolesExist: vi.fn(),
      deleteByAgentId: vi.fn(),
    };
    const restricted = new AgentService(
      agentRepo, experienceService, suggestedQuestionService, undefined, undefined, undefined, roleVisibility as never,
    );

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(agentRepo.insert).mockImplementation(async (a, afterInsert) => {
        a.id = a.id ?? 1;
        if (afterInsert) await afterInsert({} as never, a.id);
        return a.id;
      });
      vi.mocked(agentRepo.updateById).mockImplementation(async (_a, _op, _prompt, afterUpdate) => {
        if (afterUpdate) await afterUpdate({} as never);
      });
    });

    it('filters client lists by role visibility', async () => {
      vi.mocked(agentRepo.selectList).mockResolvedValue([agent(1, 'open', 1), agent(2, 'finance', 0)]);
      expect(await restricted.listAgents(7, null, false, true)).toEqual([agent(1, 'open', 1)]);
      expect(roleVisibility.filterAgentsForClient).toHaveBeenCalled();
    });

    it('rejects restricting the default agent and promoting a restricted agent', async () => {
      await expect(restricted.createAgent(
        7, 'd', null, 'p', null, null, null, null, null, 1, null,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, [3],
      )).rejects.toMatchObject({ message: '默认 Agent 必须对全员可见' });

      vi.mocked(agentRepo.findById).mockResolvedValue(agent(1, 'finance', 0));
      await expect(restricted.updateAgent(
        7, 1, null, null, null, null, null, null, null, null, 1,
      )).rejects.toMatchObject({ message: '限制可见的 Agent 不能设为默认，请先清空可见角色' });
    });

    it('rejects null visibleRoleIds on update and writes roles in the same transaction', async () => {
      vi.mocked(agentRepo.findById).mockResolvedValue(agent(1, 'a', 0));
      await expect(restricted.updateAgent(
        7, 1, null, null, null, null, null, null, null, null, null, undefined,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, null,
      )).rejects.toBeInstanceOf(BusinessException);

      await restricted.createAgent(
        7, 'fin', null, 'p', null, null, null, null, null, 0, null,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, [3],
      );
      expect(roleVisibility.replaceVisibleRoles).toHaveBeenCalledWith(1, [3], expect.anything());

      roleVisibility.replaceVisibleRoles.mockClear();
      await restricted.updateAgent(7, 1, 'renamed', null, null, null, null, null, null, null, null, undefined);
      expect(roleVisibility.replaceVisibleRoles).not.toHaveBeenCalled();
    });
  });

  describe('gitAllowedDomains（Agent 级 Git 凭据域，技术方案 2026-11-06）', () => {
    const baseAgent = { ...agent(1, 'a', 0), gitAllowedDomains: '["github.com"]' };

    it('createAgent 保留白名单与显式禁止（[] 不折叠为 null）', async () => {
      const withList = await service.createAgent(
        7, 'a', null, 'p', null, null, null, null, null, 0, null,
        undefined, undefined, undefined, ['git.acg.team'],
      );
      expect(withList.gitAllowedDomains).toBe('["git.acg.team"]');

      const withEmpty = await service.createAgent(
        7, 'a', null, 'p', null, null, null, null, null, 0, null,
        undefined, undefined, undefined, [],
      );
      expect(withEmpty.gitAllowedDomains).toBe('[]');

      const omitted = await service.createAgent(7, 'a', null, 'p', null, null, null, null, null, 0, null);
      expect(omitted.gitAllowedDomains).toBeUndefined();
    });

    it('updateAgent 四态：undefined 不改 / null 清空 / [] 禁止 / 数组白名单', async () => {
      vi.mocked(agentRepo.findById).mockResolvedValue({ ...baseAgent });

      // undefined（未传）→ 保持原值
      const keep = await service.updateAgent(7, 1, null, null, null, null, null, null, null, null, null, undefined);
      expect(keep.gitAllowedDomains).toBe('["github.com"]');

      // null → 清空
      const cleared = await service.updateAgent(
        7, 1, null, null, null, null, null, null, null, null, null, undefined,
        undefined, undefined, undefined, null,
      );
      expect(cleared.gitAllowedDomains).toBeNull();

      // [] → 显式禁止
      const forbidden = await service.updateAgent(
        7, 1, null, null, null, null, null, null, null, null, null, undefined,
        undefined, undefined, undefined, [],
      );
      expect(forbidden.gitAllowedDomains).toBe('[]');

      // 数组 → 白名单
      const listed = await service.updateAgent(
        7, 1, null, null, null, null, null, null, null, null, null, undefined,
        undefined, undefined, undefined, ['git.acg.team', 'git.zizaitianye.com'],
      );
      expect(listed.gitAllowedDomains).toBe('["git.acg.team","git.zizaitianye.com"]');
      expect(agentRepo.updateById).toHaveBeenCalled();
    });

    it('listAgents 透传「未配置」筛选参数', async () => {
      vi.mocked(agentRepo.selectList).mockResolvedValue([]);
      await service.listAgents(7, null, true, false, true);
      expect(agentRepo.selectList).toHaveBeenCalledWith(null, true, false, true);
    });
  });
});

describe('AgentService 浏览器依赖触发（V200）', () => {
  const ensurer = { ensureForSkills: vi.fn() };
  const agentRepo: AgentRepository = {
    selectList: vi.fn(),
    findById: vi.fn(async (id: number) => ({ id, name: 'a', systemPrompt: 'p', isDefault: 0 })),
    findDefault: vi.fn(),
    selectGitAllowedDomainsById: vi.fn(),
    insert: vi.fn(async (a) => { a.id = a.id ?? 1; return a.id; }),
    updateById: vi.fn(async () => undefined),
    listPromptVersions: vi.fn(),
    rollbackPrompt: vi.fn(),
    deleteById: vi.fn(),
    updateEnabled: vi.fn(),
    clearDefaultFlag: vi.fn(),
    removeSkillName: vi.fn(),
  };
  const noop = { syncExperiences: vi.fn(), deleteByAgentId: vi.fn(), listByAgentId: vi.fn(), syncSuggestedQuestions: vi.fn() } as never;
  const service = new AgentService(agentRepo, noop as never, noop, undefined, ensurer);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('createAgent 勾选 browser-use 时触发 ensureForSkills', async () => {
    await service.createAgent(7, 'a', null, 'p', ['browser-use'], null, null, null, null);
    expect(ensurer.ensureForSkills).toHaveBeenCalledWith(['browser-use']);
  });

  it('createAgent 未勾选 browser-use 也透传名单（过滤职责在 ensurer 侧）', async () => {
    await service.createAgent(7, 'a', null, 'p', ['mao-cli'], null, null, null, null);
    expect(ensurer.ensureForSkills).toHaveBeenCalledWith(['mao-cli']);
  });

  it('updateAgent skillNames 含 browser-use 时触发；清空为 null 也触发一次（不带 browser-use）', async () => {
    await service.updateAgent(7, 1, null, null, null, ['browser-use'], null, null, null, null, null, undefined);
    expect(ensurer.ensureForSkills).toHaveBeenCalledWith(['browser-use']);

    ensurer.ensureForSkills.mockClear();
    await service.updateAgent(7, 1, null, null, null, [], null, null, null, null, null, undefined);
    // skillNames=[] 折叠为 null，但 ensure 仍以本次传入名单（空数组）调用，实现方按名单判定不动作
    expect(ensurer.ensureForSkills).toHaveBeenCalledWith([]);
  });
});
