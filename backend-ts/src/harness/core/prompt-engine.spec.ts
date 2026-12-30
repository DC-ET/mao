import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { useTmpDir } from '../../testing/tmp-dir.js';
import { WEIXIN_PROJECT_KEY } from '../../domain/types.js';
import { AgentExecutionContext } from './agent-execution-context.js';
import { PromptEngine } from './prompt-engine.js';
import { WorkspaceRulesSnapshotService } from './workspace-rules-snapshot.service.js';
import { MISSING_TOOL_RESULT_PLACEHOLDER } from './message-history-normalizer.js';
import { SYNTHETIC_ATTACHMENT_PROMPT } from './tool-media-injector.js';
import { RuntimeDataResolver } from '../runtime/runtime-data-resolver.js';
import { TokenEstimator } from './token-estimator.js';
import { CompactionConfig } from './compaction-config.js';
import { buildHandoffUserContent } from './compaction-service.js';
import * as harnessLogModule from '../log.js';
import { resetPrefixMonitorForTest } from './prompt-prefix-monitor.js';
import { serializeChatRequest } from '../llm/json.js';
import type { Tool } from '../tool/tool.js';

function tool(name: string): Tool {
  return {
    getName: () => name,
    getDescription: () => `${name} desc`,
    getInputSchema: () => ({ type: 'object' }),
    getOutputSchema: () => ({}),
    execute: () => '',
  };
}

describe('PromptEngine', () => {
  it('buildRequestExpandsMarkersAndAddsCloudPromptSkillsAndTools', async () => {
    const workspace = useTmpDir('pe-ws-');
    writeFileSync(join(workspace, 'AGENTS.md'), '# agents\nrule-one\n');
    const skillLoader = {
      hasSkill: vi.fn((n: string) => n === 'java'),
      getAllNames: vi.fn(() => ['java']),
      getAllDocuments: vi.fn(() => [{ name: 'java', description: 'Java skill' }]),
    };
    const pathSandbox = { getWorkspaceRoot: () => workspace };
    const runtime = RuntimeDataResolver.forTest(join(workspace, 'runtime'), join(workspace, 'home'));
    const userCommandService = {
      getByUserIdAndName: vi.fn(async (_uid: number, name: string) => (
        name === 'review' ? { content: 'please review' } : null
      )),
    };
    const skillSync = {
      getUserSkillDocuments: vi.fn(() => [{ name: 'mine', description: 'user skill' }]),
    };
    const engine = new PromptEngine(
      skillLoader as never,
      pathSandbox as never,
      runtime,
      userCommandService as never,
      skillSync as never,
    );
    const context = new AgentExecutionContext();
    context.userId = 7;
    context.sessionId = 9;
    context.systemPrompt = 'You are Mao';
    context.experiences = ['write tests'];
    context.workspace = workspace;
    context.executionMode = 'CLOUD';
    context.isGit = true;
    context.platform = 'darwin';
    context.shellPath = 'bash';
    context.osVersion = 'Darwin 24';
    context.sessionBaseYmd = '2026-08-13';
    context.availableSkillNames = ['java', 'mine'];
    context.availableSkillDocs.set('java', { name: 'java', description: 'Java skill' });
    context.availableSkillDocs.set('mine', { name: 'mine', description: 'user skill' });
    context.tools = [tool('read_file'), tool('task_create'), tool('spawn_subagent'), tool('subagent_followup')];
    context.modelConfig = { modelId: 'gpt-5', id: 1, apiProtocol: 'openai-responses', effort: 'high' };
    context.messages = [
      { role: 'user', content: 'use ${java}$ and #{review}# and @{src/App.ts}@' },
    ];

    const request = await engine.buildRequest(context);
    expect(request.stream).toBe(true);
    expect(request.reasoning).toEqual({ effort: 'high' });
    expect(request.promptCacheKey).toBe('mao-session-9');
    expect(request.tools?.map((t) => t.function.name)).toEqual(
      expect.arrayContaining(['read_file', 'task_create', 'spawn_subagent', 'subagent_followup']),
    );
    const system = request.messages[0].content as string;
    expect(system).toContain('You are Mao');
    expect(system).toContain('最佳实践经验');
    expect(system).toContain('write tests');
    expect(system).toContain('CLOUD 云端模式');
    expect(system).toContain('可用技能');
    expect(system).toContain('**java**');
    // 技能白名单声明（防跨租户误用）：正面清单 + 边界 + 原因 + 替代出口，且目录项只留文件路径
    expect(system).toContain('你只能使用下方明确列出的技能');
    expect(system).toContain('由用户决定是否调整配置');
    expect(system).toContain('\n  文件：`');
    expect(system).not.toContain('\n  目录：`');
    expect(system).toContain('任务管理');
    expect(system).toContain('子代理委派');
    expect(system).toContain('default');
    expect(system).toContain('explorer');
    expect(system).toContain('reviewer');
    expect(system).toContain('worker');
    expect(system).toContain('子代理追问 / 纠偏');
    expect(system).toContain('rule-one');
    const user = request.messages[1].content as string;
    expect(user).toContain('/java');
    expect(user).toContain('please review');
    expect(user).toContain('src/App.ts');
  });

  it('localSkillCatalogUsesReportedExecutorDirAndOmitsPathWhenUnknown', async () => {
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const context = new AgentExecutionContext();
    context.executionMode = 'LOCAL';
    context.sessionId = 9;
    context.workspace = '/Users/me/proj';
    context.availableSkillNames = ['java'];

    // 执行端上报的真实目录（桌面带 hostKey / CLI 走 agent-cli）原样拼进提示词
    context.localSkillsDir = '~/.mao/runtime/mao.example.com/9/skills';
    const withDir = (await engine.buildRequest(context)).messages[0].content as string;
    expect(withDir).toContain('`~/.mao/runtime/mao.example.com/9/skills/java/SKILL.md`');
    expect(withDir).toContain('请使用 `read_file` 工具读取下方列出的文件路径');

    // 未上报时不能编造路径：宁可不给路径，也不引导 Agent 读一个必然不存在的文件
    context.localSkillsDir = null;
    const withoutDir = (await engine.buildRequest(context)).messages[0].content as string;
    expect(withoutDir).not.toContain('/9/skills/java/SKILL.md');
    expect(withoutDir).not.toContain('请使用 `read_file` 工具读取下方列出的文件路径');
  });

  it('feishuChannelDoesNotInjectAskUserQuestionsHint', async () => {
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const context = new AgentExecutionContext();
    context.projectKey = 'feishu-2-private-9';
    context.executionMode = 'CLOUD';
    context.workspace = '/opt/mao-data/workspace/9/projects/feishu-2-private-9';
    context.tools = [tool('ask_user_questions'), tool('read_file')];
    const request = await engine.buildRequest(context);
    const system = request.messages[0].content as string;
    // 飞书会话不再单独注入 ask_user_questions 引导；通用工具引导仍存在
    expect(system).toContain('使用ask_user_questions工具');
    expect(system).not.toContain('## 飞书提问');
    expect(system).not.toContain('用户在进度卡片的表单里提交');
  });

  it('weixinChannelAddsDefaultExperiencesAndMediaHints', async () => {
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const context = new AgentExecutionContext();
    context.projectKey = WEIXIN_PROJECT_KEY;
    context.executionMode = 'LOCAL';
    context.workspace = '/Users/me/proj';
    context.tools = [tool('send_image')];
    context.localUnsyncedSkills = [{ name: 'local', folderName: 'local', description: 'd' }];
    context.availableSkillNames = ['local'];
    context.sessionId = 1;
    const request = await engine.buildRequest(context);
    const system = request.messages[0].content as string;
    expect(system).toContain('AGENTS.md');
    expect(system).toContain('LOCAL 本地模式');
    expect(system).not.toContain('命令宿主');
    expect(system).toContain('send_image / send_file');
    expect(system).toContain('绑定了微信');
    expect(system).toContain('本地未同步');
  });

  it('channelMediaHintsFollowSessionSourceNotWorkspace', async () => {
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const systemOf = async (source: string, projectKey: string, workspace: string) => {
      const context = new AgentExecutionContext();
      context.source = source;
      context.projectKey = projectKey;
      context.workspace = workspace;
      context.executionMode = 'CLOUD';
      context.tools = [tool('send_image')];
      return (await engine.buildRequest(context)).messages[0].content as string;
    };
    const webInFeishu = await systemOf('web', 'feishu-2-private-51', '/opt/mao-data/workspace/feishu-chat/2/private-51');
    expect(webInFeishu).toContain('当前会话没有绑定外部通道');
    expect(webInFeishu).not.toContain('绑定了飞书');
    const feishu = await systemOf('feishu', 'feishu-2-private-51', '/opt/mao-data/workspace/feishu-chat/2/private-51');
    expect(feishu).toContain('绑定了飞书');
    const desktopInDingtalk = await systemOf('desktop', 'dingtalk-2-private-9', '/opt/mao-data/workspace/dingtalk-chat/2/p2p-9');
    expect(desktopInDingtalk).toContain('当前会话没有绑定外部通道');
    expect(desktopInDingtalk).not.toContain('绑定了钉钉');
    const dingtalk = await systemOf('dingtalk', 'my-project', '/ws/my-project');
    expect(dingtalk).toContain('绑定了钉钉');
  });

  it('names the LOCAL shell-tool host from platform and leaves CLOUD unchanged', async () => {
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const local = new AgentExecutionContext();
    local.executionMode = 'LOCAL';
    local.workspace = '/Users/me/proj';
    local.platform = 'darwin';
    local.shellPath = '/bin/zsh';
    const localSystem = (await engine.buildRequest(local)).messages[0].content as string;
    expect(localSystem).toContain('命令宿主：`bash --norc --noprofile`');
    expect(localSystem).toContain('Shell：/bin/zsh');
    expect(localSystem).toContain('命令在这一宿主里执行');
    expect(localSystem).not.toContain('PATH：');

    const windows = new AgentExecutionContext();
    windows.executionMode = 'LOCAL';
    windows.workspace = 'D:\\proj';
    windows.platform = 'win32';
    const windowsSystem = (await engine.buildRequest(windows)).messages[0].content as string;
    expect(windowsSystem).toContain('命令宿主：`powershell.exe -NoProfile -NonInteractive`');

    const cloud = new AgentExecutionContext();
    cloud.executionMode = 'CLOUD';
    cloud.workspace = '/opt/mao-data/workspace/1';
    cloud.platform = 'linux';
    const cloudSystem = (await engine.buildRequest(cloud)).messages[0].content as string;
    expect(cloudSystem).toContain('CLOUD 云端模式');
    expect(cloudSystem).not.toContain('命令宿主');
  });

  it('injects embed channel base and skips coding workspace when page tools exist', async () => {
    const workspace = useTmpDir('pe-embed-');
    writeFileSync(join(workspace, 'AGENTS.md'), '# agents\nshould-not-appear\n');
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => workspace } as never,
      RuntimeDataResolver.forTest(join(workspace, 'runtime'), join(workspace, 'home')),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const context = new AgentExecutionContext();
    context.userId = 3;
    context.sessionId = 8;
    context.systemPrompt = '你是服务治理页的网页助手';
    context.experiences = ['金额以页面为准'];
    context.executionMode = 'CLOUD';
    context.workspace = workspace;
    context.isGit = true;
    context.sessionBaseYmd = '2026-09-10';
    context.tools = [tool('page_screenshot'), tool('page_inspect'), tool('page_click'), tool('read_file')];
    const request = await engine.buildRequest(context);
    const system = request.messages[0].content as string;
    expect(system).toContain('你是服务治理页的网页助手');
    expect(system).toContain('金额以页面为准');
    expect(system).toContain('嵌入式对话浮窗');
    expect(system).toContain('页面上下文与可见范围');
    expect(system).toContain('自定义搜索下拉');
    expect(system).toContain('[页面上下文]');
    expect(system).toContain('[用户选中文本]');
    expect(system).toContain('attachment://');
    expect(system).toContain('不要在回复里用 Markdown 图片');
    expect(system).toContain('当前日期：`2026-09-10`');
    expect(system).not.toContain('你当前的工作目录是');
    expect(system).not.toContain('CLOUD 云端模式');
    expect(system).not.toContain('使用read_file而不是cat');
    expect(system).not.toContain('请使用 shell 执行 `date`');
    expect(system).not.toContain('用户上传的文件');
    // 浮窗只支持粘贴附件：仍需说明 @{绝对路径}@ 的读法，但不能灌编程助手的上传目录/工作区说明
    expect(system).toContain('用户可在输入框直接粘贴图片或文件');
    expect(system).not.toContain('上传目录：');
    expect(system).not.toContain('should-not-appear');
    expect(system).not.toContain('## 工作区规则');
  });

  it('injects read-only embed hints when only read page tools are exposed', async () => {
    const workspace = useTmpDir('pe-embed-ro-');
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => workspace } as never,
      RuntimeDataResolver.forTest(join(workspace, 'runtime'), join(workspace, 'home')),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const context = new AgentExecutionContext();
    context.userId = 3;
    context.sessionId = 8;
    context.executionMode = 'CLOUD';
    context.workspace = workspace;
    context.tools = [tool('page_inspect'), tool('page_observe'), tool('page_screenshot'), tool('page_wait'), tool('read_file')];
    const request = await engine.buildRequest(context);
    const system = request.messages[0].content as string;
    // 仍是 embed 通道基座，但换只读变体
    expect(system).toContain('嵌入式对话浮窗');
    expect(system).toContain('页面上下文与可见范围');
    expect(system).toContain('本部署未开启页面操作能力');
    expect(system).toContain('只能查看、不能代操作');
    // 写操作相关的指引不出现
    expect(system).not.toContain('自定义搜索下拉');
    expect(system).not.toContain('等待用户授权');
  });

  it('keeps coding workspace guidance when page tools are absent', async () => {
    const workspace = useTmpDir('pe-code-');
    writeFileSync(join(workspace, 'AGENTS.md'), '# agents\nrule-coding\n');
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => workspace } as never,
      RuntimeDataResolver.forTest(join(workspace, 'runtime'), join(workspace, 'home')),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const context = new AgentExecutionContext();
    context.executionMode = 'CLOUD';
    context.workspace = workspace;
    context.tools = [tool('read_file')];
    const request = await engine.buildRequest(context);
    const system = request.messages[0].content as string;
    expect(system).toContain('你当前的工作目录是');
    expect(system).toContain('使用read_file而不是cat');
    expect(system).toContain('rule-coding');
    expect(system).not.toContain('嵌入式对话浮窗');
    expect(system).not.toContain('页面上下文与可见范围');
  });

  it('keepsUnknownSkillAndCommandMarkers', async () => {
    const logSpy = vi.spyOn(harnessLogModule, 'harnessLog').mockImplementation(() => undefined);
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const context = new AgentExecutionContext();
    context.userId = 1;
    context.messages = [{ role: 'user', content: '${missing}$ ${label}$ #{nope}#' }];
    const request = await engine.buildRequest(context);
    expect(request.messages[1].content).toBe('${missing}$ ${label}$ #{nope}#');
    expect(request.reasoning).toBeUndefined();
    expect(request.promptCacheKey).toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith('warn', 'Skill not found for marker: ${missing}$');
    expect(logSpy).not.toHaveBeenCalledWith('warn', 'Skill not found for marker: ${label}$');
    expect(logSpy).toHaveBeenCalledWith('warn', 'Command not found for marker: #{nope}#');
    logSpy.mockRestore();
  });

  it('doesNotTreatCommandSyntaxDescriptionsAsRealCommands', async () => {
    const logSpy = vi.spyOn(harnessLogModule, 'harnessLog').mockImplementation(() => undefined);
    const getByUserIdAndName = vi.fn(async () => null);
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const context = new AgentExecutionContext();
    context.userId = 1;
    // 文档里描述 marker 语法本身：占位名、被旧正则从中间截断出的假命令，一律原样保留、
    // 不查表、不打日志。此前这些每轮 buildRequest 都刷 Command not found（线上曾全天 246 条）。
    context.messages = [{
      role: 'user',
      content: '用法见 `#{...}#` 与 #{skill_name}#，空嵌套 #{#{}}#',
    }];
    const request = await engine.buildRequest(context);
    expect(request.messages[1].content).toBe('用法见 `#{...}#` 与 #{skill_name}#，空嵌套 #{#{}}#');
    expect(getByUserIdAndName).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalledWith('warn', expect.stringContaining('Command not found'));
    logSpy.mockRestore();
  });

  it('nestedCommandMarkerExpandsInnermostValidMarker', async () => {
    // 命令名不含花括号，故 `#{#{review}#}#` 的外层无法成标记，正则落到内层唯一的合法
    // 标记 `#{review}#` 并展开它。语义确定（每轮都从 DB 原文重放，不会二次展开），
    // 也优于旧正则把 `#{review` 当命令名去查表后刷一条噪声。
    const getByUserIdAndName = vi.fn(async (_uid: number, name: string) => (
      name === 'review' ? { content: 'please review' } : null
    ));
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const context = new AgentExecutionContext();
    context.userId = 1;
    context.messages = [{ role: 'user', content: '嵌套写法 #{#{review}#}#' }];
    const request = await engine.buildRequest(context);
    expect(request.messages[1].content).toBe('嵌套写法 #{please review}#');
    expect(getByUserIdAndName).toHaveBeenCalledTimes(1);
    expect(getByUserIdAndName).toHaveBeenCalledWith(1, 'review');
  });

  it('用户命令与用户技能 marker 按运行身份展开（群聊发言者而非归属者）', async () => {
    const getByUserIdAndName = vi.fn(async (_uid: number, name: string) => (
      name === 'review' ? { content: 'please review' } : null
    ));
    const getUserSkillDocuments = vi.fn(() => [{ name: 'mine-skill', description: 'x' }]);
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName } as never,
      { getUserSkillDocuments } as never,
    );
    const context = new AgentExecutionContext();
    context.userId = 17;          // 会话归属
    context.runtimeUserId = 67;   // 本次发言者
    context.messages = [{ role: 'user', content: '请执行 #{review}# 与 ${mine-skill}$' }];
    const request = await engine.buildRequest(context);
    expect(request.messages[1].content).toBe('请执行 please review 与 /mine-skill');
    // 用户命令与用户技能都必须按运行身份查表（否则 B 的轮次会用到 A 的个人命令/技能）
    expect(getByUserIdAndName).toHaveBeenCalledWith(67, 'review');
    expect(getUserSkillDocuments).toHaveBeenCalledWith(67);
  });

  it('buildRequestInjectsSessionScopedPromptCacheKey', async () => {
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const context = new AgentExecutionContext();
    context.userId = 1;
    context.sessionId = 42;
    context.modelConfig = { modelId: 'gpt-5.6-terra', id: 1 };
    context.messages = [{ role: 'user', content: 'hi' }];
    const request = await engine.buildRequest(context);
    expect(request.promptCacheKey).toBe('mao-session-42');
  });

  it('reasoningEffortFollowsProtocolAndModelConfig', async () => {
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const build = async (modelConfig: Record<string, unknown> | null) => {
      const context = new AgentExecutionContext();
      context.userId = 1;
      context.modelConfig = modelConfig as never;
      context.messages = [{ role: 'user', content: 'hi' }];
      return engine.buildRequest(context);
    };

    // Responses 协议 + 显式 effort
    const responses = await build({ modelId: 'gpt-5', apiProtocol: 'openai-responses', effort: 'medium' });
    expect(responses.reasoning).toEqual({ effort: 'medium' });

    // Responses 协议 + effort 留空 → 默认 high
    const responsesDefault = await build({ modelId: 'gpt-5', apiProtocol: 'openai-responses' });
    expect(responsesDefault.reasoning).toEqual({ effort: 'high' });

    // OpenAI 兼容（apiProtocol 为空串）+ 自定义 effort
    const compatible = await build({ modelId: 'my-model', apiProtocol: '', effort: 'low' });
    expect(compatible.reasoning).toEqual({ effort: 'low' });

    // Anthropic 协议 → 不设置 reasoning
    const anthropic = await build({ modelId: 'claude-x', apiProtocol: 'anthropic', effort: 'high' });
    expect(anthropic.reasoning).toBeUndefined();

    // modelConfig 缺失 → 不设置 reasoning（旧行为）
    const missing = await build(null);
    expect(missing.reasoning).toBeUndefined();
  });

  it('buildRequestFillsMissingToolOutputAndKeepsParallelToolGroupBeforeImage', async () => {
    const engine = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const context = new AgentExecutionContext();
    context.modelConfig = { modelId: 'gpt-5', id: 1, apiProtocol: 'openai-responses', supportsVision: true };
    context.messages = [
      { role: 'user', content: '看图并读文件' },
      {
        role: 'assistant', content: '', toolCalls: [
          { id: 'call_01_ET_hVY3McifxdUHAsw5uQcI3406', type: 'function', function: { name: 'page_screenshot', arguments: '{}' } },
          { id: 'call_2', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        ],
      },
      { role: 'tool', toolCallId: 'call_01_ET_hVY3McifxdUHAsw5uQcI3406', content: 'shot' },
    ];
    context.toolAttachments.set('call_01_ET_hVY3McifxdUHAsw5uQcI3406', {
      mime: 'image/png', path: 'a.png', dataUri: 'data:image/png;base64,abc',
    });
    const request = await engine.buildRequest(context);
    const body = request.messages.slice(1);
    expect(body.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
    expect(body[2].toolCallId).toBe('call_01_ET_hVY3McifxdUHAsw5uQcI3406');
    expect(body[3].toolCallId).toBe('call_2');
    expect(body[3].content).toBe(MISSING_TOOL_RESULT_PLACEHOLDER);
    const parts = body[4].content as Array<{ type?: string; text?: string }>;
    expect(parts[0].text).toBe(SYNTHETIC_ATTACHMENT_PROMPT);
  });
});

describe('PromptEngine long-term memories', () => {
  function engine() {
    return new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
  }

  function context(overrides: Partial<AgentExecutionContext> = {}): AgentExecutionContext {
    const ctx = new AgentExecutionContext();
    ctx.executionMode = 'CLOUD';
    ctx.workspace = '/ws';
    ctx.experiences = ['经验一'];
    ctx.tools = [tool('read_file')];
    Object.assign(ctx, overrides);
    return ctx;
  }

  it('injectsMemorySectionAfterExperiencesWithScopeMarkersAndConflictRule', async () => {
    const ctx = context({
      memories: [
        { scope: 'PROJECT', projectKey: 'mao', content: '该仓库测试用 Vitest' },
        { scope: 'USER', projectKey: null, content: '输出报告用中文' },
      ],
    });
    const request = await engine().buildRequest(ctx);
    const system = request.messages[0].content as string;
    expect(system).toContain('## 长期记忆');
    expect(system).toContain('与用户当前消息或工作区规则冲突时，以用户当前消息为准');
    expect(system).toContain('- [项目:mao] 该仓库测试用 Vitest');
    expect(system).toContain('- [用户] 输出报告用中文');
    const experienceIdx = system.indexOf('## 最佳实践经验');
    const memoriesIdx = system.indexOf('## 长期记忆');
    expect(experienceIdx).toBeGreaterThanOrEqual(0);
    expect(memoriesIdx).toBeGreaterThan(experienceIdx);
    expect(system.indexOf('经验一')).toBeGreaterThan(experienceIdx);
    expect(system.indexOf('经验一')).toBeLessThan(memoriesIdx);
  });

  it('emptyOrNullMemoriesProduceNoSection', async () => {
    const empty = await engine().buildRequest(context({ memories: [] }));
    expect(empty.messages[0].content as string).not.toContain('## 长期记忆');
    const none = await engine().buildRequest(context());
    expect(none.messages[0].content as string).not.toContain('## 长期记忆');
  });
});

describe('PromptEngine experience library', () => {
  function engine() {
    return new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
  }

  function context(overrides: Partial<AgentExecutionContext> = {}): AgentExecutionContext {
    const ctx = new AgentExecutionContext();
    ctx.executionMode = 'CLOUD';
    ctx.workspace = '/ws';
    ctx.experiences = ['经验一'];
    ctx.tools = [tool('read_file')];
    Object.assign(ctx, overrides);
    return ctx;
  }

  it('injectsFixedPointerSectionBetweenExperiencesAndMemories', async () => {
    const ctx = context({
      experienceLibrary: { agentId: 1 },
      memories: [{ scope: 'USER', projectKey: null, content: '输出报告用中文' }],
    });
    const request = await engine().buildRequest(ctx);
    const system = request.messages[0].content as string;
    expect(system).toContain('## 团队经验库');
    expect(system).toContain('团队经验/INDEX.md');
    expect(system).toContain('YYYY-MM-DD-主题.md');
    // 敏感信息红线：路标明示不得写入密码 / 密钥
    expect(system).toContain('敏感信息');
    expect(system).toContain('密码');
    const expIdx = system.indexOf('## 最佳实践经验');
    const libIdx = system.indexOf('## 团队经验库');
    const memIdx = system.indexOf('## 长期记忆');
    expect(libIdx).toBeGreaterThan(expIdx);
    expect(libIdx).toBeLessThan(memIdx);
    // 注入型分节：manifest 可见（与 experiences/memories 同口径）
    expect(ctx.contextManifest!.sections.map((s) => s.key)).toContain('experience-library');
  });

  it('nullExperienceLibraryProducesNoSectionAndStablePrefix', async () => {
    // 路标是固定文案：开关切换只增删该节，前后其余分节文本逐字节不变
    const withLib = await engine().buildRequest(context({ experienceLibrary: { agentId: 1 } }));
    const withoutLib = await engine().buildRequest(context());
    const sysWith = withLib.messages[0].content as string;
    const sysWithout = withoutLib.messages[0].content as string;
    expect(sysWith).toContain('## 团队经验库');
    expect(sysWithout).not.toContain('## 团队经验库');
    const start = sysWith.indexOf('## 团队经验库');
    const nextSection = sysWith.indexOf('\n## ', start);
    expect(nextSection).toBeGreaterThan(start);
    expect(sysWithout).toBe(sysWith.slice(0, start) + sysWith.slice(nextSection + 1));
  });

  it('leaves a blank line before the next section heading', async () => {
    const workspace = useTmpDir('pe-gap-');
    writeFileSync(join(workspace, 'AGENTS.md'), '# 工作区\n');
    const ctx = context({
      workspace,
      projectKey: 'feishu-2-private-9',
      userId: 2,
      sessionId: 3442,
      experienceLibrary: { agentId: 1 },
      tools: [tool('read_file'), tool('send_image')],
      sessionBaseYmd: '2026-12-18',
    });
    const system = (await engine().buildRequest(ctx)).messages[0].content as string;
    expect(system).toContain('敏感信息。\n\n## 工作环境');
    expect(system).toContain('自己写只会重复。\n\n## 用户上传的文件');
    expect(system).toContain('不要改用其他方式重发。\n\n## 工作区规则');
  });
});

describe('PromptEngine context manifest', () => {
  function engine() {
    return new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
  }

  function context(overrides: Partial<AgentExecutionContext> = {}): AgentExecutionContext {
    const ctx = new AgentExecutionContext();
    ctx.executionMode = 'CLOUD';
    ctx.workspace = '/ws';
    ctx.tools = [tool('read_file')];
    Object.assign(ctx, overrides);
    return ctx;
  }

  it('system sections join equals the system message content (byte-equivalence anchor)', async () => {
    // 决策 1 硬不变量：分节收集后 join 必须逐字节等于重构前 buildSystemPrompt 的输出。
    // 13 个既有 PromptEngine 用例已锚定各通道（普通/embed/微信/LOCAL/CLOUD）的分节顺序与文本；
    // 这里再锚定「manifest 分节覆盖 = 系统消息」这一自洽不变量：去掉 system 前缀后系统消息
    // 仍完整包含每个非空分节的原文。
    const ctx = context({
      systemPrompt: 'You are Mao',
      experiences: ['经验一'],
      memories: [{ id: 42, scope: 'USER', projectKey: null, content: '输出报告用中文' }],
      sessionBaseYmd: '2026-08-13',
      messages: [{ role: 'user', content: '你好' }],
      modelConfig: { modelId: 'gpt-5', id: 1, contextWindowTokens: 200000 },
    });
    const request = await engine().buildRequest(ctx);
    const system = request.messages[0].content as string;
    expect(system).toContain('You are Mao');
    expect(system).toContain('## 最佳实践经验');
    expect(system).toContain('## 长期记忆');
    expect(system).toContain('## 工作环境');
    expect(system).toContain('## 当前日期');
    expect(system).toContain('# 使用你的工具');
    // manifest 只保留非空分节：注入型分节独立、固有系统提示聚合为单节（0.0.245）
    const manifest = ctx.contextManifest!;
    const keys = manifest.sections.map((s) => s.key);
    expect(keys).toEqual(['experiences', 'memories', 'system-prompt', 'tool-definitions', 'messages']);
    // 聚合后的「系统提示词」必须覆盖被合并掉的各节原文
    const merged = manifest.sections.find((s) => s.key === 'system-prompt')!;
    expect(merged.label).toBe('系统提示词');
    expect(system).toContain('## 工作环境');
    expect(system).toContain('## 当前日期');
    expect(system).toContain('# 使用你的工具');
  });

  it('renders the MCP working set section deterministically and keeps it out of the aggregated system prompt', async () => {
    const workingSet = {
      servers: [
        {
          name: 'fs', description: '文件系统',
          tools: [{ name: 'read_file', readOnly: true }, { name: 'write_file', readOnly: false }],
          readOnlyCount: 1, writeCount: 1, hasAnnotations: true, unavailableReason: null,
        },
        {
          name: 'github', description: '',
          tools: [], readOnlyCount: 0, writeCount: 0, hasAnnotations: false,
          unavailableReason: '连接超时',
        },
      ],
    };
    const ctx = context({
      systemPrompt: 'You are Mao',
      sessionBaseYmd: '2026-08-13',
      messages: [{ role: 'user', content: '你好' }],
      mcpWorkingSet: workingSet,
    });
    const request = await engine().buildRequest(ctx);
    const system = request.messages[0].content as string;
    expect(system).toContain('## MCP 工作集');
    expect(system).toContain('### fs（只读工具 1 个 / 可写工具 1 个）');
    expect(system).toContain('用途：文件系统');
    expect(system).toContain('- read_file [只读]');
    expect(system).toContain('- write_file\n');
    expect(system).toContain('### github（当前不可用：连接超时）');
    // 独立分节：manifest 单独统计，不并入「系统提示词」
    const section = ctx.contextManifest!.sections.find((s) => s.key === 'mcp-workingset')!;
    expect(section).toBeDefined();
    expect(section.label).toBe('MCP 工作集');
    expect(section.count).toBe(2);
    // 确定性：同一数据两次构建系统提示逐字节一致（前缀缓存前提）
    const second = await engine().buildRequest(ctx);
    expect(second.messages[0].content).toBe(system);
  });

  it('omits the MCP working set section when no working set is present', async () => {
    const ctx = context({ systemPrompt: 'You are Mao', sessionBaseYmd: '2026-08-13' });
    const request = await engine().buildRequest(ctx);
    expect(request.messages[0].content as string).not.toContain('## MCP 工作集');
    expect(ctx.contextManifest!.sections.some((s) => s.key === 'mcp-workingset')).toBe(false);
  });

  it('folds upload-file guidance into 系统提示词 instead of a standalone section', async () => {
    const withUpload = context({
      userId: 7,
      sessionId: 9,
      systemPrompt: 'You are Mao',
      sessionBaseYmd: '2026-08-13',
    });
    const withoutUpload = context({
      systemPrompt: 'You are Mao',
      sessionBaseYmd: '2026-08-13',
    });
    const request = await engine().buildRequest(withUpload);
    await engine().buildRequest(withoutUpload);
    expect(request.messages[0].content as string).toContain('## 用户上传的文件');
    expect(withUpload.contextManifest!.sections.some((s) => s.key === 'incoming-file')).toBe(false);
    const withTokens = withUpload.contextManifest!.sections.find((s) => s.key === 'system-prompt')!.tokens;
    const withoutTokens = withoutUpload.contextManifest!.sections.find((s) => s.key === 'system-prompt')!.tokens;
    expect(withTokens).toBeGreaterThan(withoutTokens);
  });

  it('构成合计 ≈ 上下文容量口径（聚合后显式带上「系统工具」节）', async () => {
    // 用户可见闭环：顶部「上下文容量」= estimateRequestTokens(messages + tools)，
    // 构成分节合计必须与它同口径，否则数字永远对不上（此前差一整个工具定义段）。
    const ctx = context({
      systemPrompt: 'You are Mao',
      sessionBaseYmd: '2026-08-13',
      messages: [{ role: 'user', content: '你好' }],
    });
    const request = await engine().buildRequest(ctx);
    const manifest = ctx.contextManifest!;
    const toolsSection = manifest.sections.find((s) => s.key === 'tool-definitions');
    expect(toolsSection).toBeDefined();
    expect(toolsSection!.label).toBe('系统工具');
    expect(toolsSection!.count).toBe(1);

    const est = new TokenEstimator();
    const sum = manifest.sections.reduce((acc, s) => acc + s.tokens, 0);
    // handoff 与 messages 口径重叠，仅在无摘要时严格相等。
    // 分节各自 floor((bytes+3)/4) 再相加，和整段拼接再估算最多差几个 token；
    // 分节补结尾空行会再挪一次字节边界。
    const water = est.estimateRequestTokens(request);
    expect(Math.abs(sum - water)).toBeLessThanOrEqual(5);
  });

  it('section token sum ≈ system prompt estimate within per-section tolerance', async () => {
    const ctx = context({
      systemPrompt: 'You are Mao',
      experiences: ['经验一', '经验二'],
      sessionBaseYmd: '2026-08-13',
    });
    const request = await engine().buildRequest(ctx);
    const system = request.messages[0].content as string;
    const estimator = new TokenEstimator();
    const total = estimator.countTokens(system);
    // 只看属于 system 消息的分节：聚合后的「系统提示词」+ 各注入型节
    // （注入型分节不导出常量，这里按 key 白名单穷举，避免为测试扩大模块导出面）
    const injected = ['experiences', 'memories', 'skills', 'workspace-rules'];
    const sysSections = ctx.contextManifest!.sections.filter(
      (s) => s.key === 'system-prompt' || injected.includes(s.key),
    );
    const sum = sysSections.reduce((acc, s) => acc + s.tokens, 0);
    // countTokens 对拼接有 ±1 取整误差，容差 = 节数
    expect(Math.abs(sum - total)).toBeLessThanOrEqual(sysSections.length);
  });

  it('messages section counts final request messages excluding system', async () => {
    const ctx = context({
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'hi' },
      ],
    });
    const request = await engine().buildRequest(ctx);
    const messagesSection = ctx.contextManifest!.sections.find((s) => s.key === 'messages')!;
    const nonSystem = request.messages.filter((m) => m.role !== 'system');
    expect(messagesSection.count).toBe(nonSystem.length);
    expect(messagesSection.tokens).toBeGreaterThan(0);
  });

  it('no messages section when conversation is empty (system-only request)', async () => {
    const ctx = context({ messages: [] });
    await engine().buildRequest(ctx);
    expect(ctx.contextManifest!.sections.some((s) => s.key === 'messages')).toBe(false);
  });

  it('memoryIds mirrors injected memory ids and is empty when memories absent', async () => {
    const withMem = context({
      memories: [
        { id: 7, scope: 'USER', projectKey: null, content: 'a' },
        { id: 8, scope: 'PROJECT', projectKey: 'mao', content: 'b' },
      ],
    });
    await engine().buildRequest(withMem);
    expect(withMem.contextManifest!.memoryIds).toEqual([7, 8]);

    const noMem = context();
    await engine().buildRequest(noMem);
    expect(noMem.contextManifest!.memoryIds).toEqual([]);
  });

  it('handoff section present iff sessionSummary non-empty, token from buildHandoffUserContent', async () => {
    const est = new TokenEstimator();
    const withSummary = context({ sessionSummary: '已完成登录页改造，下一步补测试', messages: [{ role: 'user', content: '继续' }] });
    await engine().buildRequest(withSummary);
    const handoff = withSummary.contextManifest!.sections.find((s) => s.key === 'handoff')!;
    expect(handoff).toBeDefined();
    expect(handoff.tokens).toBe(est.estimateMessages([{ role: 'user', content: buildHandoffUserContent('已完成登录页改造，下一步补测试') }]));

    const withoutSummary = context({ messages: [{ role: 'user', content: 'hi' }] });
    await engine().buildRequest(withoutSummary);
    expect(withoutSummary.contextManifest!.sections.some((s) => s.key === 'handoff')).toBe(false);
  });

  it('estimatedWindowTokens prefers model contextWindowTokens then compaction config default', async () => {
    const modelCtx = context({ modelConfig: { modelId: 'm', id: 1, contextWindowTokens: 128000 } });
    await engine().buildRequest(modelCtx);
    expect(modelCtx.contextManifest!.estimatedWindowTokens).toBe(128000);

    const cfgCtx = context();
    const cfg = new CompactionConfig();
    cfg.contextWindowTokens = 200000;
    cfgCtx.compactionConfig = cfg;
    await engine().buildRequest(cfgCtx);
    expect(cfgCtx.contextManifest!.estimatedWindowTokens).toBe(200000);
  });

  it('注入引用规范分节：系统消息含契约原文，manifest 聚合进「系统提示词」单节（keys 不变）', async () => {
    const ctx = context({
      systemPrompt: 'You are Mao',
      sessionBaseYmd: '2026-08-13',
      messages: [{ role: 'user', content: '你好' }],
    });
    const request = await engine().buildRequest(ctx);
    const system = request.messages[0].content as string;
    expect(system).toContain('## 引用规范');
    expect(system).toContain('[^n^]');
    // 防模型混用脚注语法：显式禁止写定义行 / URL / 自行罗列来源列表
    expect(system).toContain('不要写 `[^n^]: 链接` 形式的脚注定义行');
    expect(system).toContain('不要出现任何 URL');
    expect(system).toContain('来源列表由系统按标记自动生成');
    // 固有文案：不进 INJECTED_SECTION_KEYS，manifest 分节 key 列表与聚合口径不变
    //（本 describe 的 context 不带 experiences/memories，故 keys 为 system-prompt + tool-definitions + messages）
    expect(ctx.contextManifest!.sections.map((s) => s.key))
      .toEqual(['system-prompt', 'tool-definitions', 'messages']);
    const merged = ctx.contextManifest!.sections.find((s) => s.key === 'system-prompt')!;
    expect(merged.label).toBe('系统提示词');
  });

  it('embed 页面 Agent 不注入引用规范（无联网工具面）', async () => {
    const ctx = context({
      systemPrompt: 'You are Mao',
      sessionBaseYmd: '2026-08-13',
      messages: [{ role: 'user', content: '你好' }],
      tools: [tool('page_inspect')],
    });
    const request = await engine().buildRequest(ctx);
    expect(request.messages[0].content as string).not.toContain('## 引用规范');
  });
});

describe('PromptEngine 会话日期锚定与跨天提示', () => {
  function engine() {
    return new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
  }

  function context(overrides: Partial<AgentExecutionContext> = {}): AgentExecutionContext {
    const ctx = new AgentExecutionContext();
    ctx.executionMode = 'CLOUD';
    ctx.workspace = '/ws';
    ctx.tools = [tool('read_file')];
    Object.assign(ctx, overrides);
    return ctx;
  }

  function body(msg: { content?: unknown } | undefined): string {
    return String(msg?.content ?? '');
  }

  it('系统提示日期节改为「会话开始日期」语义并解释 date-change 标签', async () => {
    const ctx = context({ sessionBaseYmd: '2026-10-12', messages: [{ role: 'user', content: '你好' }] });
    const request = await engine().buildRequest(ctx);
    const system = request.messages[0].content as string;
    expect(system).toContain('## 当前日期');
    expect(system).toContain('当前日期：`2026-10-12`（星期一）');
    expect(system).toContain('本节日期是本会话首条用户消息的日期，会话内固定不变');
    expect(system).toContain('以标签内日期为准');
    expect(system).toContain('如需精确到时分秒的时间，请使用 shell 执行 `date` 命令获取');
  });

  it('同一天连续多轮：无标签，system 与历史前缀逐字节不变', async () => {
    const ctx = context({
      sessionBaseYmd: '2026-10-12',
      messages: [
        { role: 'user', content: '第一问', senderYmd: '2026-10-12' },
        { role: 'assistant', content: '第一答' },
        { role: 'user', content: '第二问', senderYmd: '2026-10-12' },
      ],
    });
    const first = await engine().buildRequest(ctx);
    expect(JSON.stringify(first.messages!.slice(1))).not.toContain('date-change');

    // 追加同日用户消息：已有前缀逐字节不变
    ctx.messages.push({ role: 'assistant', content: '第二答' });
    ctx.messages.push({ role: 'user', content: '第三问', senderYmd: '2026-10-12' });
    const second = await engine().buildRequest(ctx);
    expect(second.messages!.slice(0, first.messages!.length)).toEqual(first.messages);
  });

  it('跨天追加消息：除尾部新增外前缀逐字节不变，system 段不变化', async () => {
    const sameDay = context({
      sessionBaseYmd: '2026-10-12',
      messages: [
        { role: 'user', content: '第一问', senderYmd: '2026-10-12' },
        { role: 'assistant', content: '第一答' },
      ],
    });
    const before = await engine().buildRequest(sameDay);

    const nextDay = context({
      sessionBaseYmd: '2026-10-12',
      messages: [
        { role: 'user', content: '第一问', senderYmd: '2026-10-12' },
        { role: 'assistant', content: '第一答' },
        { role: 'user', content: '隔天再问', senderYmd: '2026-10-13' },
      ],
    });
    const after = await engine().buildRequest(nextDay);

    // 核心验收：system 段与全部历史前缀不变，新日期只以新增文本出现在尾部消息里
    expect(after.messages!.slice(0, before.messages!.length)).toEqual(before.messages);
    const tail = body(after.messages![after.messages!.length - 1]);
    expect(tail).toContain('<date-change>系统提示：当前日期已变更为 2026-10-13（星期二）');
    expect(tail.endsWith('\n\n隔天再问')).toBe(true);
  });

  it('跨天标签只写在请求副本里，不污染 context.messages', async () => {
    const ctx = context({
      sessionBaseYmd: '2026-10-12',
      messages: [
        { role: 'user', content: '隔天再问', senderYmd: '2026-10-13' },
      ],
    });
    const request = await engine().buildRequest(ctx);
    expect(body(request.messages![1])).toContain('<date-change>');
    expect(ctx.messages[0].content).toBe('隔天再问');
    expect(JSON.stringify(ctx.messages)).not.toContain('date-change');
  });

  it('含快捷命令 marker 且跨天的用户消息：展开后仍带标签且不丢字段', async () => {
    const userCommandService = {
      getByUserIdAndName: vi.fn(async (_uid: number, name: string) => (
        name === 'review' ? { content: '请审查本次改动' } : null
      )),
    };
    const pe = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      userCommandService as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const ctx = context({
      userId: 7,
      sessionId: 9,
      sessionBaseYmd: '2026-10-12',
      messages: [{ role: 'user', content: '#{review}# 隔天的任务', senderYmd: '2026-10-13' }],
    });
    const request = await pe.buildRequest(ctx);
    const tail = body(request.messages![1]);
    expect(tail).toContain('<date-change>');
    expect(tail).toContain('请审查本次改动');
    expect(tail).toContain('隔天的任务');
    // marker 展开必须保留 senderYmd，否则跨天标签会漏发
    expect(request.messages![1].senderYmd).toBe('2026-10-13');
    // 上下文原文未被展开污染（M-13 不变量）
    expect(ctx.messages[0].content).toBe('#{review}# 隔天的任务');
  });

  it('多模态用户消息跨天：头部新增 text part，图片顺序不变', async () => {
    const image = { type: 'image_url', imageUrl: { url: 'data:image/png;base64,abc' } };
    const ctx = context({
      sessionBaseYmd: '2026-10-12',
      messages: [{ role: 'user', content: [image], senderYmd: '2026-10-13' }],
    });
    const request = await engine().buildRequest(ctx);
    const parts = request.messages![1].content as Array<{ type?: string; text?: string }>;
    expect(parts).toHaveLength(2);
    expect(parts[0].type).toBe('text');
    expect(parts[0].text).toContain('<date-change>');
    expect(parts[1].type).toBe('image_url');
    // 原数组未被原地改动
    expect((ctx.messages[0].content as unknown[]).length).toBe(1);
  });

  it('多模态用户消息里的快捷指令 marker 同样展开（带图消息不再漏指令）', async () => {
    // 会话 2290：`#{talk}#` 开头的带图消息整条被 typeof content !== 'string' 跳过，
    // Agent 只看到 marker 以外的正文，指令内容（对话模式约束）从未进入上下文。
    const getByUserIdAndName = vi.fn(async (_uid: number, name: string) => (
      name === 'talk' ? { content: '用自然语言沟通需求，每次只讨论 1～2 个点' } : null
    ));
    const pe = new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const ctx = context();
    ctx.userId = 2;
    const image = { type: 'image_url', imageUrl: { url: 'data:image/png;base64,abc' } };
    ctx.messages = [{
      role: 'user',
      content: [
        { type: 'text', text: '#{talk}# 我在想，创建信号哨兵时能否支持勾选注入 MAO_TOKEN？\n\n[图片 1] https://x/y.png' },
        image,
      ],
    }];
    const request = await pe.buildRequest(ctx);
    const parts = request.messages![1].content as Array<{ type?: string; text?: string }>;
    // text part 里的 marker 被展开成命令正文，其余文字保留
    expect(parts[0].text).toContain('用自然语言沟通需求');
    expect(parts[0].text).not.toContain('#{talk}#');
    expect(parts[0].text).toContain('创建信号哨兵时能否支持勾选注入 MAO_TOKEN？');
    // 图片 part 原样、顺序不变
    expect(parts[1]).toBe(image);
    expect(parts).toHaveLength(2);
    // M-13 不变量：上下文原文（含 parts 数组）未被污染
    expect((ctx.messages[0].content as unknown[])[0]).toEqual({
      type: 'text',
      text: '#{talk}# 我在想，创建信号哨兵时能否支持勾选注入 MAO_TOKEN？\n\n[图片 1] https://x/y.png',
    });
    expect(getByUserIdAndName).toHaveBeenCalledWith(2, 'talk');
  });

  it('多模态用户消息无 marker 时 parts 原样返回（不产生新数组）', async () => {
    const ctx = context();
    ctx.userId = 1;
    const image = { type: 'image_url', imageUrl: { url: 'data:image/png;base64,abc' } };
    const parts = [{ type: 'text', text: '普通提问' }, image];
    ctx.messages = [{ role: 'user', content: parts }];
    const request = await engine().buildRequest(ctx);
    expect(request.messages![1].content).toBe(parts);
  });

  it('多模态用户消息：未知命令 marker 原样保留并告警', async () => {
    const logSpy = vi.spyOn(harnessLogModule, 'harnessLog').mockImplementation(() => undefined);
    const ctx = context();
    ctx.userId = 1;
    ctx.messages = [{
      role: 'user',
      content: [
        { type: 'text', text: '#{nope}# 看图' },
        { type: 'image_url', imageUrl: { url: 'data:image/png;base64,abc' } },
      ],
    }];
    const request = await engine().buildRequest(ctx);
    const parts = request.messages![1].content as Array<{ type?: string; text?: string }>;
    expect(parts[0].text).toBe('#{nope}# 看图');
    expect(parts[1].type).toBe('image_url');
    expect(logSpy).toHaveBeenCalledWith('warn', 'Command not found for marker: #{nope}#');
    logSpy.mockRestore();
  });

  it('多模态用户消息里的技能与文件引用 marker 一并展开', async () => {
    const pe = new PromptEngine(
      { hasSkill: () => true, getAllNames: () => ['java'], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
    const ctx = context();
    ctx.userId = 1;
    ctx.messages = [{
      role: 'user',
      content: [
        { type: 'text', text: '参考 ${java}$ 与 @{src/App.ts}@' },
        { type: 'image_url', imageUrl: { url: 'data:image/png;base64,abc' } },
      ],
    }];
    const request = await pe.buildRequest(ctx);
    const parts = request.messages![1].content as Array<{ type?: string; text?: string }>;
    expect(parts[0].text).toBe('参考 /java 与 src/App.ts');
    expect(parts[1].type).toBe('image_url');
  });

  it('压缩边界前的日期参照参与首条窗口消息的比较', async () => {
    const ctx = context({
      sessionBaseYmd: '2026-10-12',
      previousUserYmdBefore: '2026-10-13',
      messages: [{ role: 'user', content: '边界后首条', senderYmd: '2026-10-13' }],
    });
    const request = await engine().buildRequest(ctx);
    expect(body(request.messages![1])).toBe('边界后首条');
  });

  it('带标签的请求副本里，最后一条真实用户消息仍被判为真实用户消息', async () => {
    const ctx = context({
      sessionBaseYmd: '2026-10-12',
      messages: [{ role: 'user', content: '隔天再问', senderYmd: '2026-10-13' }],
    });
    const request = await engine().buildRequest(ctx);
    const { isRealUserMessage } = await import('./compaction-service.js');
    expect(isRealUserMessage(request.messages![1])).toBe(true);
    // 系统注入通知仍被正确判为非真实用户消息（判定语义未被标签破坏）
    expect(isRealUserMessage({ role: 'user', content: '<system-notice>\nhi\n</system-notice>' })).toBe(false);
  });

  it('sessionBaseYmd 缺失时不渲染日期节也不打标签（与改造前一致）', async () => {
    const ctx = context({ messages: [{ role: 'user', content: '你好', senderYmd: '2026-10-13' }] });
    const request = await engine().buildRequest(ctx);
    expect(request.messages[0].content as string).not.toContain('## 当前日期');
    expect(body(request.messages![1])).toBe('你好');
  });
});

// —— 前缀稳定性守卫（技术方案 2026-10-12 §4.6）——
// 「请求前缀逐字节稳定」是前缀缓存的硬不变量：system 单条 + tools 原样，本轮内容只追加到尾部。
// 任何人把易变内容塞进 system、或让工具顺序抖动，这些测试立刻失败，失败信息点名变化项。
describe('PromptEngine prefix stability guards', () => {
  function engine() {
    return new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
  }

  function context(overrides: Partial<AgentExecutionContext> = {}): AgentExecutionContext {
    const ctx = new AgentExecutionContext();
    ctx.executionMode = 'CLOUD';
    ctx.workspace = '/ws';
    ctx.sessionId = 77;
    ctx.tools = [tool('read_file'), tool('shell')];
    Object.assign(ctx, overrides);
    return ctx;
  }

  it('sameContextBuildsByteIdenticalRequest', async () => {
    const ctx = context({
      systemPrompt: 'You are Mao',
      memories: [{ id: 1, scope: 'USER', projectKey: null, content: '记忆一' }],
      messages: [{ role: 'user', content: '第一轮' }],
    });
    const first = await engine().buildRequest(ctx);
    const second = await engine().buildRequest(ctx);
    expect(JSON.stringify(second.messages)).toBe(JSON.stringify(first.messages));
    expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
  });

  it('appendingUserMessageKeepsPreviousPrefix', async () => {
    const ctx = context({
      systemPrompt: 'You are Mao',
      messages: [{ role: 'user', content: '第一轮' }],
    });
    const before = await engine().buildRequest(ctx);
    ctx.messages.push({ role: 'user', content: '第二轮' });
    const after = await engine().buildRequest(ctx);
    const prefix = after.messages.slice(0, before.messages.length);
    expect(JSON.stringify(prefix)).toBe(JSON.stringify(before.messages));
    expect(JSON.stringify(after.tools)).toBe(JSON.stringify(before.tools));
    expect(after.messages.length).toBe(before.messages.length + 1);
  });

  it('prefixMonitorReportsChangedSection', async () => {
    resetPrefixMonitorForTest();
    const logSpy = vi.spyOn(harnessLogModule, 'harnessLog').mockImplementation(() => undefined);
    try {
      const ctx = context({
        memories: [{ id: 1, scope: 'USER', projectKey: null, content: '记忆一' }],
        messages: [{ role: 'user', content: '第一轮' }],
      });
      const engineInstance = engine();
      await engineInstance.buildRequest(ctx);
      logSpy.mockClear();
      // 相同输入再 build 一次：不产生告警
      await engineInstance.buildRequest(ctx);
      expect(logSpy).not.toHaveBeenCalledWith('warn', expect.stringContaining('prefix changed'));

      // 只改 memories：告警必须点名 memories，而不是把整串 diff 甩给读者
      ctx.memories = [{ id: 1, scope: 'USER', projectKey: null, content: '记忆一（已更新）' }];
      await engineInstance.buildRequest(ctx);
      expect(logSpy).toHaveBeenCalledWith('warn', expect.stringContaining('changedSections=[memories]'));
    } finally {
      logSpy.mockRestore();
      resetPrefixMonitorForTest();
    }
  });

  it('serializedBodyDoesNotContainInternalFields', async () => {
    const ctx = context({
      systemPrompt: 'You are Mao',
      messages: [{ role: 'user', content: 'hi' }],
    });
    const request = await engine().buildRequest(ctx);
    const body = serializeChatRequest(request, 'gpt-test', true);
    const serialized = JSON.stringify(body);
    // 内部执行摘要 summary 不属于 Chat Completions 协议；promptCacheKey 走 prompt_cache_key 顶层键
    expect(serialized).not.toContain('"summary"');
    expect(serialized).not.toContain('promptCacheKey');
    expect(body).toHaveProperty('prompt_cache_key', 'mao-session-77');
  });
});

describe('PromptEngine 工作区规则会话级快照', () => {
  function fakeRepo() {
    const rows = new Map<number, Record<string, unknown>>();
    return {
      rows,
      selectBySessionId: vi.fn(async (sessionId: number) => rows.get(sessionId) ?? null),
      upsert: vi.fn(async (row: Record<string, unknown>) => {
        rows.set(row.sessionId as number, { ...row });
      }),
      deleteBySessionId: vi.fn(async (sessionId: number) => (rows.delete(sessionId) ? 1 : 0)),
    };
  }

  function engineWithSnapshot(workspace: string, repo: ReturnType<typeof fakeRepo>) {
    return new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => workspace } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
      new WorkspaceRulesSnapshotService(repo as never),
    );
  }

  function plainEngine(workspace: string) {
    // 第 6 参缺省：退化为改造前行为（每轮读盘、不落库）
    return new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => workspace } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
  }

  function context(workspace: string, sessionId: number | null): AgentExecutionContext {
    const ctx = new AgentExecutionContext();
    ctx.executionMode = 'CLOUD';
    ctx.workspace = workspace;
    ctx.sessionId = sessionId;
    ctx.tools = [tool('read_file')];
    return ctx;
  }

  function systemOf(request: { messages?: Array<{ content?: unknown }> }): string {
    return String(request.messages?.[0]?.content ?? '');
  }

  it('同会话两次 buildRequest 之间改写 AGENTS.md：system 首条消息逐字节不变', async () => {
    resetPrefixMonitorForTest();
    const workspace = useTmpDir('pe-rules-');
    writeFileSync(join(workspace, 'AGENTS.md'), '## 索引\n\n- repo-a\n');
    const repo = fakeRepo();
    const engine = engineWithSnapshot(workspace, repo);
    const logSpy = vi.spyOn(harnessLogModule, 'harnessLog').mockImplementation(() => undefined);
    try {
      const first = await engine.buildRequest(context(workspace, 811));
      expect(systemOf(first)).toContain('- repo-a');
      expect(repo.upsert).toHaveBeenCalledOnce();

      writeFileSync(join(workspace, 'AGENTS.md'), '## 索引\n\n- repo-a\n- repo-b\n');
      const second = await engine.buildRequest(context(workspace, 811));
      expect(systemOf(second)).toBe(systemOf(first));
      expect(systemOf(second)).not.toContain('- repo-b');
      // 前缀没有变化：monitor 不应告警
      expect(logSpy).not.toHaveBeenCalledWith('warn', expect.stringContaining('prefix changed'));
    } finally {
      logSpy.mockRestore();
      resetPrefixMonitorForTest();
    }
  });

  it('换 sessionId（新会话）立刻使用新内容', async () => {
    resetPrefixMonitorForTest();
    const workspace = useTmpDir('pe-rules-');
    writeFileSync(join(workspace, 'AGENTS.md'), '## 索引\n\n- repo-a\n');
    const repo = fakeRepo();
    const engine = engineWithSnapshot(workspace, repo);

    await engine.buildRequest(context(workspace, 811));
    writeFileSync(join(workspace, 'AGENTS.md'), '## 索引\n\n- repo-a\n- repo-b\n');
    const fresh = await engine.buildRequest(context(workspace, 812));

    expect(systemOf(fresh)).toContain('- repo-b');
    expect(repo.upsert).toHaveBeenCalledTimes(2);
  });

  it('已冻结后 AGENTS.md 被删空：该节仍在且字节不变（不摘节）', async () => {
    resetPrefixMonitorForTest();
    const workspace = useTmpDir('pe-rules-');
    writeFileSync(join(workspace, 'AGENTS.md'), '## 索引\n\n- repo-a\n');
    const repo = fakeRepo();
    const engine = engineWithSnapshot(workspace, repo);

    const first = await engine.buildRequest(context(workspace, 811));
    rmSync(join(workspace, 'AGENTS.md'));
    const second = await engine.buildRequest(context(workspace, 811));

    expect(systemOf(second)).toBe(systemOf(first));
    expect(systemOf(second)).toContain('- repo-a');
  });

  it('首轮无规则文件时不注入该节，文件出现后该节出现（§3.4 一次性 miss）', async () => {
    resetPrefixMonitorForTest();
    const workspace = useTmpDir('pe-rules-');
    const repo = fakeRepo();
    const engine = engineWithSnapshot(workspace, repo);

    const first = await engine.buildRequest(context(workspace, 813));
    expect(systemOf(first)).not.toContain('## 工作区规则');
    expect(repo.upsert).not.toHaveBeenCalled();

    writeFileSync(join(workspace, 'AGENTS.md'), '## 索引\n\n- repo-c\n');
    const second = await engine.buildRequest(context(workspace, 813));
    expect(systemOf(second)).toContain('## 工作区规则');
    expect(systemOf(second)).toContain('- repo-c');
  });

  it('未注入快照服务时保持改造前行为：每轮读盘、变更即生效', async () => {
    resetPrefixMonitorForTest();
    const workspace = useTmpDir('pe-rules-');
    writeFileSync(join(workspace, 'AGENTS.md'), '## 索引\n\n- repo-a\n');
    const engine = plainEngine(workspace);

    await engine.buildRequest(context(workspace, 814));
    writeFileSync(join(workspace, 'AGENTS.md'), '## 索引\n\n- repo-a\n- repo-b\n');
    const second = await engine.buildRequest(context(workspace, 814));

    expect(systemOf(second)).toContain('- repo-b');
  });

  it('LOCAL 模式同样冻结桌面端上报的 rules 内容', async () => {
    resetPrefixMonitorForTest();
    const workspace = useTmpDir('pe-rules-');
    const repo = fakeRepo();
    const engine = engineWithSnapshot(workspace, repo);
    const local = (agentsMdContent: string | null): AgentExecutionContext => {
      const ctx = context(workspace, 815);
      ctx.executionMode = 'LOCAL';
      ctx.agentsMdContent = agentsMdContent;
      return ctx;
    };

    const first = await engine.buildRequest(local('## 索引\n\n- repo-a\n'));
    const second = await engine.buildRequest(local('## 索引\n\n- repo-a\n- repo-b\n'));
    expect(systemOf(second)).toBe(systemOf(first));

    // 桌面端漏报（内容为 null）：仍注入快照文本，不摘节
    const third = await engine.buildRequest(local(null));
    expect(systemOf(third)).toBe(systemOf(first));
  });

  it('超过 200 行的 AGENTS.md 仍按 200 行截断，且冻结的就是截断后的文本', async () => {
    resetPrefixMonitorForTest();
    const workspace = useTmpDir('pe-rules-');
    const lines = Array.from({ length: 260 }, (_, i) => `- line-${i}`);
    writeFileSync(join(workspace, 'AGENTS.md'), lines.join('\n'));
    const repo = fakeRepo();
    const engine = engineWithSnapshot(workspace, repo);

    const request = await engine.buildRequest(context(workspace, 817));
    const system = systemOf(request);
    expect(system).toContain('- line-199');
    expect(system).not.toContain('- line-200');
    expect(system).toContain('当前仅展示前200行规则');
    // 冻结内容 = 注入内容（所见即所存）：行数上限只在这一处生效
    const pinned = repo.rows.get(817) as { rulesText: string };
    expect(pinned.rulesText).toBe(system.slice(system.indexOf('## 工作区规则')));
  });

  it('嵌入网页浮窗（page_* 工具）会话不注入规则节，也不读盘/不落快照行', async () => {
    resetPrefixMonitorForTest();
    const workspace = useTmpDir('pe-rules-');
    writeFileSync(join(workspace, 'AGENTS.md'), '## 索引\n\n- repo-a\n');
    const repo = fakeRepo();
    const engine = engineWithSnapshot(workspace, repo);
    const ctx = context(workspace, 818);
    ctx.tools = [tool('page_inspect'), tool('page_screenshot')];

    const request = await engine.buildRequest(ctx);

    expect(systemOf(request)).not.toContain('## 工作区规则');
    expect(systemOf(request)).not.toContain('- repo-a');
    expect(repo.selectBySessionId).not.toHaveBeenCalled();
    expect(repo.upsert).not.toHaveBeenCalled();
  });

  it('sessionId 为空（非 harness 场景）不走快照，直接用读盘内容', async () => {
    resetPrefixMonitorForTest();
    const workspace = useTmpDir('pe-rules-');
    writeFileSync(join(workspace, 'AGENTS.md'), '## 索引\n\n- repo-a\n');
    const repo = fakeRepo();
    const engine = engineWithSnapshot(workspace, repo);

    const request = await engine.buildRequest(context(workspace, null));
    expect(systemOf(request)).toContain('- repo-a');
    expect(repo.upsert).not.toHaveBeenCalled();
    expect(repo.selectBySessionId).not.toHaveBeenCalled();
  });

  it('快照查询失败时降级为读盘内容，不阻断对话', async () => {
    resetPrefixMonitorForTest();
    const workspace = useTmpDir('pe-rules-');
    writeFileSync(join(workspace, 'AGENTS.md'), '## 索引\n\n- repo-a\n');
    const repo = {
      selectBySessionId: vi.fn(async () => {
        throw new Error('db down');
      }),
      upsert: vi.fn(async () => {}),
      deleteBySessionId: vi.fn(async () => 1),
    };
    const engine = engineWithSnapshot(workspace, repo);
    const logSpy = vi.spyOn(harnessLogModule, 'harnessLog').mockImplementation(() => undefined);
    try {
      const request = await engine.buildRequest(context(workspace, 816));
      expect(systemOf(request)).toContain('- repo-a');
      expect(logSpy).toHaveBeenCalledWith('warn', expect.stringContaining('falling back to disk content'), expect.anything());
    } finally {
      logSpy.mockRestore();
    }
  });
});
void mkdirSync;

describe('PromptEngine 自定义 HTTP 工具目录分节（技术方案 2026-10-19 §5.2）', () => {
  function engine() {
    return new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
  }

  function context(overrides: Partial<AgentExecutionContext> = {}): AgentExecutionContext {
    const ctx = new AgentExecutionContext();
    ctx.executionMode = 'CLOUD';
    ctx.workspace = '/ws';
    ctx.tools = [tool('read_file')];
    Object.assign(ctx, overrides);
    return ctx;
  }

  const catalog = {
    tools: [
      { name: 'weather', displayName: '天气查询', method: 'GET', readOnly: true, description: '查询城市天气' },
      { name: 'create_order', displayName: '下单', method: 'POST', readOnly: false, description: '创建订单' },
    ],
  };

  it('renders the catalog section without any parameter schema (lazy-load constitution)', async () => {
    const ctx = context({ systemPrompt: 'You are Mao', sessionBaseYmd: '2026-08-13', customHttpTools: catalog });
    const system = (await engine().buildRequest(ctx)).messages[0].content as string;
    expect(system).toContain('## 自定义 HTTP 工具');
    expect(system).toContain('先用 http_describe 取该工具的参数字段，再用 http_call 执行');
    expect(system).toContain('- weather（天气查询）— 查询城市天气 [GET, 只读]');
    expect(system).toContain('- create_order（下单）— 创建订单 [POST, 可写]');
    // 懒加载宪法：目录只含名称/用途/方法/只读标记，绝不展开 schema
    expect(system).not.toContain('properties');
    expect(system).not.toContain('inputSchema');
    const section = ctx.contextManifest!.sections.find((s) => s.key === 'custom-http-tools')!;
    expect(section).toBeDefined();
    expect(section.label).toBe('自定义 HTTP 工具');
    expect(section.count).toBe(2);
  });

  it('omits the section when the catalog is null or empty', async () => {
    for (const value of [null, { tools: [] }]) {
      const ctx = context({ systemPrompt: 'You are Mao', sessionBaseYmd: '2026-08-13', customHttpTools: value });
      const system = (await engine().buildRequest(ctx)).messages[0].content as string;
      expect(system).not.toContain('## 自定义 HTTP 工具');
      expect(ctx.contextManifest!.sections.some((s) => s.key === 'custom-http-tools')).toBe(false);
    }
  });

  it('stays deterministic across builds', async () => {
    const ctx = context({
      systemPrompt: 'You are Mao',
      sessionBaseYmd: '2026-08-13',
      customHttpTools: { tools: [catalog.tools[0]!] },
    });
    const request = await engine().buildRequest(ctx);
    const system = request.messages[0].content as string;
    const second = await engine().buildRequest(ctx);
    expect(second.messages[0].content).toBe(system);
  });

  it('places the catalog section after the MCP working set section (stable order)', async () => {
    const ctx = context({
      systemPrompt: 'You are Mao',
      sessionBaseYmd: '2026-08-13',
      mcpWorkingSet: {
        servers: [{
          name: 'fs', description: '', tools: [{ name: 'read_file', readOnly: true }],
          readOnlyCount: 1, writeCount: 0, hasAnnotations: true, unavailableReason: null,
        }],
      },
      customHttpTools: catalog,
    });
    await engine().buildRequest(ctx);
    const keys = ctx.contextManifest!.sections.map((s) => s.key);
    expect(keys.indexOf('mcp-workingset')).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf('custom-http-tools')).toBeGreaterThan(keys.indexOf('mcp-workingset'));
  });
});

describe('PromptEngine runtime identity', () => {
  function makeEngine(workspace: string) {
    const skillLoader = {
      hasSkill: vi.fn(() => false),
      getAllNames: vi.fn(() => [] as string[]),
      getAllDocuments: vi.fn(() => []),
    };
    const runtime = RuntimeDataResolver.forTest(join(workspace, 'runtime'), join(workspace, 'home'));
    const skillSync = { getUserSkillDocuments: vi.fn(() => []) };
    return new PromptEngine(
      skillLoader as never,
      { getWorkspaceRoot: () => workspace } as never,
      runtime,
      { getByUserIdAndName: vi.fn(async () => null) } as never,
      skillSync as never,
    );
  }

  function baseContext(workspace: string): AgentExecutionContext {
    const context = new AgentExecutionContext();
    context.sessionId = 100;
    context.executionMode = 'CLOUD';
    context.workspace = workspace;
    context.messages = [];
    return context;
  }

  it('run身份 != 归属：技能路径/上传目录按运行身份、渲染执行身份段', async () => {
    const workspace = useTmpDir('pe-identity-');
    const engine = makeEngine(workspace);
    const context = baseContext(workspace);
    context.userId = 17;
    context.runtimeUserId = 67;
    context.runtimeUserDisplayName = '秦翌翔';
    context.availableSkillNames = ['java'];
    context.availableSkillDocs.set('java', { name: 'java', description: 'Java skill' });

    const request = await engine.buildRequest(context);
    const system = request.messages[0].content as string;
    // 技能路径与上传目录都取运行身份（67），不再出现归属者（17）路径空间
    expect(system).toContain(join(workspace, 'runtime', '67', '100', 'skills', 'java', 'SKILL.md'));
    expect(system).not.toContain(join(workspace, 'runtime', '17', '100'));
    expect(system).toContain(join(workspace, 'runtime', '67', '100', 'incoming'));
    // 执行身份段：声明两侧身份与出路
    expect(system).toContain('## 执行身份');
    expect(system).toContain('用户 #67 秦翌翔');
    expect(system).toContain('用户 #17');
    // MCP 已知差异（§7）：避免模型把「MCP 走归属者」误判为身份漂移
    expect(system).toContain('MCP 工具仍绑定会话归属者一侧');
  });

  it('身份一致时不渲染执行身份段（普通会话前缀零变化）', async () => {
    const workspace = useTmpDir('pe-identity-same-');
    const engine = makeEngine(workspace);
    const context = baseContext(workspace);
    context.userId = 7;
    context.runtimeUserId = 7;
    context.availableSkillNames = ['java'];
    context.availableSkillDocs.set('java', { name: 'java', description: 'Java skill' });

    const request = await engine.buildRequest(context);
    const system = request.messages[0].content as string;
    expect(system).not.toContain('## 执行身份');
    expect(system).toContain(join(workspace, 'runtime', '7', '100', 'skills', 'java', 'SKILL.md'));
  });

  it('runtimeUserId 缺省时回落 userId（兼容旧调用）', async () => {
    const workspace = useTmpDir('pe-identity-fallback-');
    const engine = makeEngine(workspace);
    const context = baseContext(workspace);
    context.userId = 9;
    context.availableSkillNames = ['java'];
    context.availableSkillDocs.set('java', { name: 'java', description: 'Java skill' });

    const request = await engine.buildRequest(context);
    const system = request.messages[0].content as string;
    expect(system).toContain(join(workspace, 'runtime', '9', '100', 'skills', 'java', 'SKILL.md'));
    expect(system).not.toContain('## 执行身份');
  });
});

describe('PromptEngine 任务台账 notice 注入（技术方案 2026-11-25 §3.2.4）', () => {
  function makeNoticeEngine() {
    return new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
  }

  function noticeContext(messages: ChatMessageLike[]): AgentExecutionContext {
    const context = new AgentExecutionContext();
    context.sessionId = 9;
    context.executionMode = 'CLOUD';
    context.messages = messages;
    return context;
  }

  type ChatMessageLike = AgentExecutionContext['messages'][number];

  it('notice 非空时作为 user 消息追加在请求最后，且为 <system-notice> 包裹', async () => {
    const engine = makeNoticeEngine();
    const context = noticeContext([{ role: 'user', content: '继续' }]);
    context.todoStateNotice = '当前任务台账（系统注入的权威状态，不要向用户复述本条）：\n- #1 pending a\n进度：0/1 已完成。';
    const request = await engine.buildRequest(context);
    const last = request.messages[request.messages.length - 1];
    expect(last.role).toBe('user');
    expect(last.content).toBe(
      '<system-notice>\n当前任务台账（系统注入的权威状态，不要向用户复述本条）：\n- #1 pending a\n进度：0/1 已完成。\n</system-notice>',
    );
  });

  it('notice 为 null 时不追加消息（无台账请求与现状一致，回归兜底）', async () => {
    const engine = makeNoticeEngine();
    const context = noticeContext([{ role: 'user', content: '普通问题' }]);
    const request = await engine.buildRequest(context);
    expect(request.messages[request.messages.length - 1].content).toBe('普通问题');
    expect(request.messages.some((m) => typeof m.content === 'string' && m.content.includes('任务台账'))).toBe(false);
  });

  it('notice 状态不变时两次 buildRequest 渲染逐字节一致（前缀缓存验证）', async () => {
    const engine = makeNoticeEngine();
    const context = noticeContext([{ role: 'user', content: '继续' }]);
    context.todoStateNotice = '任务台账：3/3 已完成。';
    const first = await engine.buildRequest(context);
    const second = await engine.buildRequest(context);
    expect(second.messages).toEqual(first.messages);
  });

  it('notice 内容变化时只有尾部一条变化（前缀保持）', async () => {
    const engine = makeNoticeEngine();
    const context = noticeContext([{ role: 'user', content: '继续' }]);
    context.todoStateNotice = '进度：0/2 已完成。';
    const first = await engine.buildRequest(context);
    const firstLen = first.messages.length;
    context.todoStateNotice = '进度：1/2 已完成。';
    const second = await engine.buildRequest(context);
    expect(second.messages.length).toBe(firstLen);
    // 共同前缀逐字节一致：notice 只在尾部，不重写历史
    expect(second.messages.slice(0, -1)).toEqual(first.messages.slice(0, -1));
  });
});


describe('PromptEngine 恢复续跑中断告知（技术方案 2026-12-19 §4.2）', () => {
  function makeNoticeEngine() {
    return new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
  }

  function noticeContext(messages: AgentExecutionContext['messages']): AgentExecutionContext {
    const context = new AgentExecutionContext();
    context.sessionId = 9;
    context.executionMode = 'CLOUD';
    context.messages = messages;
    return context;
  }

  it('interruptionNotice 非空时作为 user 消息追加在请求尾部（<system-notice> 包裹）且消费即清', async () => {
    const engine = makeNoticeEngine();
    const context = noticeContext([{ role: 'user', content: '继续' }]);
    context.interruptionNotice = '恢复续跑告知';
    const request = await engine.buildRequest(context);
    const last = request.messages[request.messages.length - 1];
    expect(last.role).toBe('user');
    expect(last.content).toBe('<system-notice>\n恢复续跑告知\n</system-notice>');
    // 消费即清：仅恢复后首次请求注入
    expect(context.interruptionNotice).toBeNull();
    const second = await engine.buildRequest(context);
    expect(second.messages[second.messages.length - 1].content).toBe('继续');
    // 不写回 context.messages、不落库
    expect(context.messages.some((m) => typeof m.content === 'string' && m.content.includes('恢复续跑告知'))).toBe(false);
  });

  it('interruptionNotice 为 null 时不追加消息', async () => {
    const engine = makeNoticeEngine();
    const context = noticeContext([{ role: 'user', content: '普通问题' }]);
    const request = await engine.buildRequest(context);
    expect(request.messages[request.messages.length - 1].content).toBe('普通问题');
  });
});

describe('PromptEngine 通道群聊 chatId / conversationId / 群名称', () => {
  function engineWithRoot(root: string): PromptEngine {
    return new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => root } as never,
      RuntimeDataResolver.forTest(join(root, 'runtime'), join(root, 'home')),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
  }

  function contextWithWorkspace(workspace: string, channelGroupTitle: string | null = null): AgentExecutionContext {
    const context = new AgentExecutionContext();
    context.executionMode = 'CLOUD';
    context.workspace = workspace;
    context.channelGroupTitle = channelGroupTitle;
    context.tools = [tool('read_file')];
    return context;
  }

  async function systemOf(
    workspace: string,
    root: string,
    channelGroupTitle: string | null = null,
  ): Promise<string> {
    const request = await engineWithRoot(root).buildRequest(contextWithWorkspace(workspace, channelGroupTitle));
    return (request.messages?.[0]?.content ?? '') as string;
  }

  it('飞书群聊工作区在「工作环境」节注入群 chatId 与群名称', async () => {
    const root = useTmpDir('pe-channel-chat-');
    const workspace = join(root, 'feishu-chat', '2', 'oc_group_1');
    mkdirSync(workspace, { recursive: true });
    const system = await systemOf(workspace, root, '飞书测试群');
    expect(system).toContain('## 工作环境');
    expect(system).toContain('- 飞书群聊 chatId：`oc_group_1`\n');
    expect(system).toContain('- 飞书群名称：`飞书测试群`\n');
  });

  it('钉钉群聊工作区在「工作环境」节注入 conversationId 与群名称', async () => {
    const root = useTmpDir('pe-channel-chat-');
    const workspace = join(root, 'dingtalk-chat', '3', 'cid_group_1');
    mkdirSync(workspace, { recursive: true });
    const system = await systemOf(workspace, root, '钉钉测试群');
    expect(system).toContain('- 钉钉群聊 conversationId：`cid_group_1`\n');
    expect(system).toContain('- 钉钉群名称：`钉钉测试群`\n');
    expect(system).not.toContain('飞书群聊 chatId');
  });

  it('群名称为空时只注入群 id，不输出群名称行', async () => {
    const root = useTmpDir('pe-channel-chat-');
    const workspace = join(root, 'feishu-chat', '2', 'oc_group_1');
    mkdirSync(workspace, { recursive: true });
    const system = await systemOf(workspace, root);
    expect(system).toContain('- 飞书群聊 chatId：`oc_group_1`\n');
    expect(system).not.toContain('飞书群名称');
  });

  it('群名称压成单行并去掉反引号', async () => {
    const root = useTmpDir('pe-channel-chat-');
    const workspace = join(root, 'dingtalk-chat', '3', 'cid_group_1');
    mkdirSync(workspace, { recursive: true });
    const system = await systemOf(workspace, root, ' 钉钉群 `A`\n第二行 ');
    expect(system).toContain("- 钉钉群名称：`钉钉群 'A' 第二行`\n");
  });

  it('飞书私聊 / 钉钉私聊 / 普通工作区不注入群字段', async () => {
    const root = useTmpDir('pe-channel-chat-');
    for (const workspace of [
      join(root, 'feishu-chat', '2', 'private-9'),
      join(root, 'dingtalk-chat', '3', 'p2p-9'),
      join(root, 'project', 'demo'),
    ]) {
      mkdirSync(workspace, { recursive: true });
      const system = await systemOf(workspace, root, '不应出现的群名');
      expect(system).not.toContain('飞书群聊 chatId');
      expect(system).not.toContain('钉钉群聊 conversationId');
      expect(system).not.toContain('群名称');
    }
  });

  it('目录 leaf 经 encodeURIComponent 时还原原始群 id', async () => {
    const root = useTmpDir('pe-channel-chat-');
    const workspace = join(root, 'feishu-chat', '2', encodeURIComponent('oc_group/1'));
    mkdirSync(workspace, { recursive: true });
    const system = await systemOf(workspace, root);
    expect(system).toContain('- 飞书群聊 chatId：`oc_group/1`\n');
  });
});

describe('PromptEngine 多设备协同提示', () => {
  function engine() {
    return new PromptEngine(
      { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
      { getWorkspaceRoot: () => '/ws' } as never,
      RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
      { getByUserIdAndName: async () => null } as never,
      { getUserSkillDocuments: () => [] } as never,
    );
  }

  function context(overrides: Partial<AgentExecutionContext> = {}): AgentExecutionContext {
    const ctx = new AgentExecutionContext();
    ctx.executionMode = 'CLOUD';
    ctx.workspace = '/ws';
    ctx.tools = [tool('read_file')];
    ctx.availableSkillNames = ['mao-cli'];
    Object.assign(ctx, overrides);
    return ctx;
  }

  it('mao-cli 技能可用时注入，位于技能目录之前，且聚合进系统提示词单节', async () => {
    const ctx = context({ systemPrompt: 'You are Mao', sessionBaseYmd: '2026-12-30' });
    const request = await engine().buildRequest(ctx);
    const system = request.messages[0].content as string;
    expect(system).toContain('## 多设备协同');
    expect(system).toContain('已连接 Mao 的其他本地设备');
    expect(system).toContain('经用户确认后再执行');
    expect(system).toContain('先阅读 `mao-cli` 技能文档再操作');
    expect(system.indexOf('## 多设备协同')).toBeLessThan(system.indexOf('## 可用技能'));
    // 固有文案：不进 manifest 独立分节
    expect(ctx.contextManifest!.sections.some((s) => s.key === 'multi-device')).toBe(false);
    // 固定文案：两次构建逐字节一致（前缀缓存前提）
    const second = await engine().buildRequest(context({ systemPrompt: 'You are Mao', sessionBaseYmd: '2026-12-30' }));
    expect(second.messages[0].content).toBe(system);
  });

  it('mao-cli 技能不可用时不注入', async () => {
    const ctx = context({
      systemPrompt: 'You are Mao',
      sessionBaseYmd: '2026-12-30',
      availableSkillNames: ['java'],
    });
    const request = await engine().buildRequest(ctx);
    expect(request.messages[0].content as string).not.toContain('## 多设备协同');
  });

  it('embed 页面 Agent 不注入多设备协同', async () => {
    const ctx = context({
      systemPrompt: 'You are Mao',
      sessionBaseYmd: '2026-12-30',
      tools: [tool('page_inspect')],
    });
    const request = await engine().buildRequest(ctx);
    expect(request.messages[0].content as string).not.toContain('## 多设备协同');
  });
});
