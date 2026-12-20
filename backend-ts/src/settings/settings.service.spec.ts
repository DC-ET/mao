import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import {
  ADMIN_MENU_HIDDEN_KEY,
  BROWSER_REPLAY_ARCHIVE_BUCKET_KEY,
  BROWSER_REPLAY_ARCHIVE_ENABLED_KEY,
  BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY,
  BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY,
  BROWSER_REPLAY_TTL_DAYS_KEY,
  parseAdminMenuHidden,
  SystemSettingService,
} from './settings.service.js';
import { encryptAesGcmNonNull } from '../crypto/aes-gcm.js';
import type { AgentLookup, ModelLookup, SystemSetting, SystemSettingRepository } from './types.js';

function setting(key: string, category: string, editable: number): SystemSetting {
  return { id: 1, settingKey: key, category, value: '20', editable };
}

describe('SystemSettingService', () => {
  beforeEach(() => {
    vi.mocked(mapper.list).mockReset();
    vi.mocked(mapper.findByKey).mockReset();
    vi.mocked(mapper.updateById).mockReset();
    vi.mocked(agentLookup.findById).mockReset();
    vi.mocked(modelLookup.findById).mockReset();
  });

  const mapper: SystemSettingRepository = {
    list: vi.fn(),
    findByKey: vi.fn(),
    updateById: vi.fn(),
    transaction: vi.fn(async (fn: (repo: SystemSettingRepository) => Promise<unknown>) => fn(mapper)),
  };
  const agentLookup: AgentLookup = { findById: vi.fn() };
  const modelLookup: ModelLookup = { findById: vi.fn() };
  const runtime = {
    workspaceRoot: '/workspace',
    skillsDir: '/skills',
  };

  function service(): SystemSettingService {
    return new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime });
  }

  it('getGitScopePolicy：strict 仅识别严格值，缺省 / 非法值一律 lenient（升级默认）', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    expect(await service().getGitScopePolicy()).toBe('lenient');

    const row = (value: string) => ({ ...setting('gitToken.scopePolicy', 'Agent 与模型', 1), value });
    vi.mocked(mapper.findByKey).mockResolvedValue(row('strict'));
    expect(await service().getGitScopePolicy()).toBe('strict');

    vi.mocked(mapper.findByKey).mockResolvedValue(row('  STRICT  '));
    expect(await service().getGitScopePolicy()).toBe('strict');

    vi.mocked(mapper.findByKey).mockResolvedValue(row('lenient'));
    expect(await service().getGitScopePolicy()).toBe('lenient');

    vi.mocked(mapper.findByKey).mockResolvedValue(row('bogus'));
    expect(await service().getGitScopePolicy()).toBe('lenient');
  });

  it('updateRejectsReadonlySetting', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('workspace.root', '运行环境', 0));
    await expect(service().update('workspace.root', '/tmp/workspace')).rejects.toThrow(BusinessException);
    await expect(service().update('workspace.root', '/tmp/workspace')).rejects.toThrow(/仅展示/);
  });

  it('updateValidatesPositiveIntegerSettings', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('audit.retentionDays', '审计', 1));
    await expect(service().update('audit.retentionDays', '0')).rejects.toThrow(/正整数/);
  });

  it('updateValidatesContainerHostsSettings', async () => {
    // 容器域名解析（V176）：继承开关只接受 true/false；自定义规则走 JSON + 保留段校验
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('runtime.container.inheritHostHosts', '运行环境', 1));
    await expect(service().update('runtime.container.inheritHostHosts', 'yes')).rejects.toThrow(/true 或 false/);

    const extra = setting('runtime.container.extraHosts', '运行环境', 1);
    vi.mocked(mapper.findByKey).mockResolvedValue(extra);
    await expect(service().update('runtime.container.extraHosts', '[{"host":"a.com","ip":"127.0.0.1"}]'))
      .rejects.toThrow(/容器域名解析规则不合法/);
    const updated = await service().update('runtime.container.extraHosts', '[{"host":"A.com.","ip":"10.0.0.1"}]');
    expect(updated.value).toBe('[{"host":"A.com.","ip":"10.0.0.1"}]');
  });

  it('updateValidatesContainerAutoUpgradeSwitch', async () => {
    // 容器自动升级总开关（V178）：只接受 true / false
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('runtime.container.autoUpgrade', '运行环境', 1));
    await expect(service().update('runtime.container.autoUpgrade', 'yes')).rejects.toThrow(/容器自动升级开关/);
    const updated = await service().update('runtime.container.autoUpgrade', 'false');
    expect(updated.value).toBe('false');
  });

  it('refuses to turn off password login when it is the only method', async () => {
    const store = new Map<string, SystemSetting>();
    const put = (key: string, value: string) => {
      store.set(key, { id: 1, settingKey: key, category: '集成配置', value, editable: 1 });
    };
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => store.get(key) ?? null);
    put('auth.password.enabled', 'true');

    await expect(service().update('auth.password.enabled', 'yes')).rejects.toThrow(/true 或 false/);
    await expect(service().update('auth.password.enabled', 'false')).rejects.toThrow(/至少保留一种登录方式/);
    expect(mapper.updateById).not.toHaveBeenCalled();

    put('auth.feishu.enabled', 'true');
    put('auth.feishu.appId', 'cli_real');
    const updated = await service().update('auth.password.enabled', 'false');
    expect(updated.value).toBe('false');

    await expect(service().update('auth.feishu.enabled', 'false')).rejects.toThrow(/至少保留一种登录方式/);
  });

  it('updatePersistsEditableSetting', async () => {
    const row = setting('audit.retentionDays', '审计', 1);
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    const updated = await service().update('audit.retentionDays', '365');
    expect(updated.value).toBe('365');
    expect(mapper.updateById).toHaveBeenCalledWith(row);
  });

  it('updateAllowsEmptyWeixinAgentId', async () => {
    const row = setting(SystemSettingService.WEIXIN_AGENT_ID_KEY, '微信', 1);
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    const updated = await service().update(SystemSettingService.WEIXIN_AGENT_ID_KEY, '');
    expect(updated.value).toBe('');
    expect(mapper.updateById).toHaveBeenCalledWith(row);
  });

  it('updateValidatesWeixinAgentExists', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting(SystemSettingService.WEIXIN_AGENT_ID_KEY, '微信', 1));
    vi.mocked(agentLookup.findById).mockResolvedValue(null);
    await expect(service().update(SystemSettingService.WEIXIN_AGENT_ID_KEY, '9')).rejects.toThrow(/Agent 不存在/);
  });

  it('updateRejectsNewlyAssignedDisabledWeixinAgent', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting(SystemSettingService.WEIXIN_AGENT_ID_KEY, '微信', 1));
    vi.mocked(agentLookup.findById).mockResolvedValue({ id: 9, enabled: 0 });
    await expect(service().update(SystemSettingService.WEIXIN_AGENT_ID_KEY, '9')).rejects.toThrow(/已停用/);
  });

  it('updateKeepsAlreadyConfiguredDisabledWeixinAgent', async () => {
    const row = setting(SystemSettingService.WEIXIN_AGENT_ID_KEY, '微信', 1);
    row.value = '9';
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    vi.mocked(agentLookup.findById).mockResolvedValue({ id: 9, enabled: 0 });
    const updated = await service().update(SystemSettingService.WEIXIN_AGENT_ID_KEY, '9');
    expect(updated.value).toBe('9');
  });

  it('updateAcceptsValidWeixinAgentId', async () => {
    const row = setting(SystemSettingService.WEIXIN_AGENT_ID_KEY, '微信', 1);
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    vi.mocked(agentLookup.findById).mockResolvedValue({ id: 9 });
    const updated = await service().update(SystemSettingService.WEIXIN_AGENT_ID_KEY, '9');
    expect(updated.value).toBe('9');
  });

  it('updateAllowsEmptyEmbedAgentId', async () => {
    const row = setting(SystemSettingService.EMBED_AGENT_ID_KEY, '集成配置', 1);
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    const updated = await service().update(SystemSettingService.EMBED_AGENT_ID_KEY, '');
    expect(updated.value).toBe('');
    expect(mapper.updateById).toHaveBeenCalledWith(row);
  });

  it('updateRejectsNonNumericEmbedAgentId', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting(SystemSettingService.EMBED_AGENT_ID_KEY, '集成配置', 1));
    await expect(service().update(SystemSettingService.EMBED_AGENT_ID_KEY, 'abc')).rejects.toThrow(/浮窗助手配置必须是有效的 Agent ID/);
    expect(agentLookup.findById).not.toHaveBeenCalled();
  });

  it('updateValidatesEmbedAgentExists', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting(SystemSettingService.EMBED_AGENT_ID_KEY, '集成配置', 1));
    vi.mocked(agentLookup.findById).mockResolvedValue(null);
    await expect(service().update(SystemSettingService.EMBED_AGENT_ID_KEY, '9')).rejects.toThrow(/Agent 不存在/);
  });

  it('updateRejectsNewlyAssignedDisabledEmbedAgent', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting(SystemSettingService.EMBED_AGENT_ID_KEY, '集成配置', 1));
    vi.mocked(agentLookup.findById).mockResolvedValue({ id: 9, enabled: 0 });
    await expect(service().update(SystemSettingService.EMBED_AGENT_ID_KEY, '9')).rejects.toThrow(/已停用/);
  });

  it('updateKeepsAlreadyConfiguredDisabledEmbedAgent', async () => {
    const row = setting(SystemSettingService.EMBED_AGENT_ID_KEY, '集成配置', 1);
    row.value = '9';
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    vi.mocked(agentLookup.findById).mockResolvedValue({ id: 9, enabled: 0 });
    const updated = await service().update(SystemSettingService.EMBED_AGENT_ID_KEY, '9');
    expect(updated.value).toBe('9');
  });

  it('updateAcceptsValidEmbedAgentId', async () => {
    const row = setting(SystemSettingService.EMBED_AGENT_ID_KEY, '集成配置', 1);
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    vi.mocked(agentLookup.findById).mockResolvedValue({ id: 9 });
    const updated = await service().update(SystemSettingService.EMBED_AGENT_ID_KEY, '9');
    expect(updated.value).toBe('9');
  });

  it('updateAllowsEmptyWeixinModelId', async () => {
    const row = setting(SystemSettingService.WEIXIN_MODEL_ID_KEY, '微信', 1);
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    const updated = await service().update(SystemSettingService.WEIXIN_MODEL_ID_KEY, '');
    expect(updated.value).toBe('');
  });

  it('updateValidatesWeixinModelExists', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting(SystemSettingService.WEIXIN_MODEL_ID_KEY, '微信', 1));
    vi.mocked(modelLookup.findById).mockResolvedValue(null);
    await expect(service().update(SystemSettingService.WEIXIN_MODEL_ID_KEY, '8')).rejects.toThrow(/模型不存在/);
  });

  it('updateAcceptsValidWeixinModelId', async () => {
    const row = setting(SystemSettingService.WEIXIN_MODEL_ID_KEY, '微信', 1);
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    vi.mocked(modelLookup.findById).mockResolvedValue({ id: 8 });
    const updated = await service().update(SystemSettingService.WEIXIN_MODEL_ID_KEY, '8');
    expect(updated.value).toBe('8');
  });

  it('updateAllowsEmptyTitleModelId', async () => {
    const row = setting(SystemSettingService.SESSION_TITLE_MODEL_ID_KEY, '会话', 1);
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    const updated = await service().update(SystemSettingService.SESSION_TITLE_MODEL_ID_KEY, '');
    expect(updated.value).toBe('');
  });

  it('updateValidatesTitleModelExists', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting(SystemSettingService.SESSION_TITLE_MODEL_ID_KEY, '会话', 1));
    vi.mocked(modelLookup.findById).mockResolvedValue(null);
    await expect(service().update(SystemSettingService.SESSION_TITLE_MODEL_ID_KEY, '8')).rejects.toThrow(/模型不存在/);
  });

  it('updateAcceptsValidTitleModelId', async () => {
    const row = setting(SystemSettingService.SESSION_TITLE_MODEL_ID_KEY, '会话', 1);
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    vi.mocked(modelLookup.findById).mockResolvedValue({ id: 8 });
    const updated = await service().update(SystemSettingService.SESSION_TITLE_MODEL_ID_KEY, '8');
    expect(updated.value).toBe('8');
  });

  it('updateAllowsEmptyGitCommitMessageModelId', async () => {
    const row = setting(SystemSettingService.GIT_COMMIT_MESSAGE_MODEL_ID_KEY, '代码', 1);
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    const updated = await service().update(SystemSettingService.GIT_COMMIT_MESSAGE_MODEL_ID_KEY, '');
    expect(updated.value).toBe('');
  });

  it('updateValidatesGitCommitMessageModelExists', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting(SystemSettingService.GIT_COMMIT_MESSAGE_MODEL_ID_KEY, '代码', 1));
    vi.mocked(modelLookup.findById).mockResolvedValue(null);
    await expect(service().update(SystemSettingService.GIT_COMMIT_MESSAGE_MODEL_ID_KEY, '8')).rejects.toThrow(/模型不存在/);
  });

  it('updateAcceptsValidGitCommitMessageModelId', async () => {
    const row = setting(SystemSettingService.GIT_COMMIT_MESSAGE_MODEL_ID_KEY, '代码', 1);
    vi.mocked(mapper.findByKey).mockResolvedValue(row);
    vi.mocked(modelLookup.findById).mockResolvedValue({ id: 8 });
    const updated = await service().update(SystemSettingService.GIT_COMMIT_MESSAGE_MODEL_ID_KEY, '8');
    expect(updated.value).toBe('8');
  });

  it('listReturnsLdapSwitchAsStoredDbValue', async () => {
    vi.mocked(mapper.list).mockResolvedValue([setting('auth.ldap.enabled', '集成配置', 1)]);
    const svc = new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime });
    expect((await svc.list(null))[0].value).toBe('20');
  });

  it('listMasksSecretValues', async () => {
    const secretRow = setting('auth.feishu.appSecret', '集成配置', 1);
    secretRow.isSecret = 1;
    secretRow.value = 'enc:v1:ciphertext';
    vi.mocked(mapper.list).mockResolvedValue([secretRow]);
    const svc = new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime }, 'k');
    expect((await svc.list(null))[0].value).toBe('******');
  });

  it('updateSecretEncryptsAndDecryptsRoundTrip', async () => {
    const secretRow = setting('auth.feishu.appSecret', '集成配置', 1);
    secretRow.isSecret = 1;
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (key === 'auth.feishu.appSecret') return secretRow;
      return null;
    });
    const svc = new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime }, 'test-secret-key');
    const updated = await svc.update('auth.feishu.appSecret', 'my-app-secret');
    expect(updated.value).toBe('******');
    expect(secretRow.value).not.toBe('my-app-secret');
    expect(String(secretRow.value)).toContain(':');
    const cfg = await svc.getFeishuOAuthConfig();
    expect(cfg.appSecret).toBe('my-app-secret');
    expect(cfg.redirectUri).toBe('http://localhost:9080/api/v1/auth/feishu/callback');
  });

  it('getDingtalkOauthConfigReadsAndDecryptsSecret', async () => {
    const secretRow = setting('dingtalk.oauth.clientSecret', '集成配置', 1);
    secretRow.isSecret = 1;
    secretRow.value = encryptAesGcmNonNull('ding-secret', 'test-secret-key');
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (key === 'dingtalk.oauth.clientId') return { ...setting(key, '集成配置', 1), value: 'ding-client' };
      if (key === 'dingtalk.oauth.clientSecret') return secretRow;
      if (key === 'dingtalk.oauth.redirectUri') return { ...setting(key, '集成配置', 1), value: 'https://mao.example/api/v1/dingtalk/oauth/callback' };
      return null;
    });
    const svc = new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime }, 'test-secret-key');
    expect(await svc.getDingtalkOauthConfig()).toEqual({
      clientId: 'ding-client',
      clientSecret: 'ding-secret',
      redirectUri: 'https://mao.example/api/v1/dingtalk/oauth/callback',
    });
  });

  it('getDingtalkOauthConfigFallsBackToEmptyWhenUnset', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    expect(await service().getDingtalkOauthConfig()).toEqual({ clientId: '', clientSecret: '', redirectUri: '' });
  });

  it('updateDingtalkRedirectUriRejectsNonHttpScheme', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('dingtalk.oauth.redirectUri', '集成配置', 1));
    await expect(service().update('dingtalk.oauth.redirectUri', 'ftp://mao.example/cb')).rejects.toThrow(/http/);
  });

  it('updateDingtalkSecretEncrypts', async () => {
    const secretRow = setting('dingtalk.oauth.clientSecret', '集成配置', 1);
    secretRow.isSecret = 1;
    vi.mocked(mapper.findByKey).mockResolvedValue(secretRow);
    const svc = new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime }, 'test-secret-key');
    const updated = await svc.update('dingtalk.oauth.clientSecret', 'ding-new-secret');
    expect(updated.value).toBe('******');
    expect(secretRow.value).not.toBe('ding-new-secret');
    expect((await svc.getDingtalkOauthConfig()).clientSecret).toBe('ding-new-secret');
  });

  it('updateSecretRejectsMaskSubmission', async () => {
    const secretRow = setting('auth.ldap.password', '集成配置', 1);
    secretRow.isSecret = 1;
    secretRow.value = 'enc:v1:ciphertext';
    vi.mocked(mapper.findByKey).mockResolvedValue(secretRow);
    const svc = new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime }, 'k');
    await expect(svc.update('auth.ldap.password', '******')).rejects.toThrow(/掩码/);
  });

  it('updateSecretNullMeansNoChange', async () => {
    const secretRow = setting('auth.ldap.password', '集成配置', 1);
    secretRow.isSecret = 1;
    secretRow.value = 'enc:v1:ciphertext';
    vi.mocked(mapper.findByKey).mockResolvedValue(secretRow);
    const svc = new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime }, 'k');
    const result = await svc.update('auth.ldap.password', null);
    expect(result.value).toBe('******');
    expect(mapper.updateById).not.toHaveBeenCalled();
  });

  it('updateSecretRejectsWhenSecretKeyMissing', async () => {
    const secretRow = setting('tools.tavilyApiKey', '集成配置', 1);
    secretRow.isSecret = 1;
    vi.mocked(mapper.findByKey).mockResolvedValue(secretRow);
    const svc = new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime }, '');
    await expect(svc.update('tools.tavilyApiKey', 'tvly-xxx')).rejects.toThrow(/SETTINGS_SECRET/);
  });

  it('updateValidatesStorageModeEnum', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('upload.storageMode', '集成配置', 1));
    await expect(service().update('upload.storageMode', 's3')).rejects.toThrow(/local \/ oss \/ cos \/ obs/);
    await expect(service().update('upload.storageMode', 'cos')).resolves.toBeTruthy();
    await expect(service().update('upload.storageMode', 'obs')).resolves.toBeTruthy();
  });

  it('updateValidatesWebSearchProviderEnum', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('tools.webSearchProvider', '集成配置', 1));
    await expect(service().update('tools.webSearchProvider', 'bing')).rejects.toThrow(/tavily 或 tinyfish/);
  });

  it('getWebSearchConfigDefaultsToTavily', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    const cfg = await service().getWebSearchConfig();
    expect(cfg.provider).toBe('tavily');
    expect(cfg.tavily.apiKey).toBe('');
    expect(cfg.tavily.maxResults).toBe(5);
    expect(cfg.tinyfish.apiKey).toBe('');
    expect(cfg.tinyfish.baseUrl).toBe('https://api.search.tinyfish.ai');
  });

  it('getWebSearchConfigReadsTinyfishProvider', async () => {
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (key === 'tools.webSearchProvider') return { id: 1, settingKey: key, value: 'tinyfish', category: '集成配置', editable: 1 } as SystemSetting;
      return null;
    });
    const cfg = await service().getWebSearchConfig();
    expect(cfg.provider).toBe('tinyfish');
  });

  it('updateValidatesLdapUrlScheme', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('auth.ldap.url', '集成配置', 1));
    await expect(service().update('auth.ldap.url', 'example.test')).rejects.toThrow(/ldap:\/\/ 或 ldaps:\/\//);
  });

  it('getUploadConfigAppliesDefaults', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    const cfg = await service().getUploadConfig();
    expect(cfg).toEqual({ storageMode: 'local', baseUrl: '', maxSizeMb: 1024 });
  });

  it('getSiteBaseUrlPrefersSiteSetting', async () => {
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => (
      key === 'site.baseUrl'
        ? { id: 1, settingKey: key, category: '集成配置', value: 'https://mao.example.com', editable: 1 }
        : null
    ));
    await expect(service().getSiteBaseUrl()).resolves.toBe('https://mao.example.com');
  });

  it('getSiteBaseUrlFallsBackToUploadBaseUrl', async () => {
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => (
      key === 'upload.baseUrl'
        ? { id: 1, settingKey: key, category: '集成配置', value: 'https://mao.example.com', editable: 1 }
        : null
    ));
    await expect(service().getSiteBaseUrl()).resolves.toBe('https://mao.example.com');
  });

  it('getSiteBaseUrlReturnsNullWhenBothUnset', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    await expect(service().getSiteBaseUrl()).resolves.toBeNull();
  });

  it('updateRejectsSiteBaseUrlWithoutScheme', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('site.baseUrl', '集成配置', 1));
    await expect(service().update('site.baseUrl', 'mao.example.com')).rejects.toThrow(/http/);
  });

  it('getAgentRuntimeConfigAppliesDefaults', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    const cfg = await service().getAgentRuntimeConfig();
    expect(cfg).toEqual({ threadPoolSize: 20, threadPoolMax: 100, threadPoolQueue: 200, wsIdleTimeoutMs: 90000 });
  });

  it('getAgentRuntimeConfigReadsStoredValues', async () => {
    const rows: Record<string, string> = {
      'agent.threadPoolSize': '8',
      'agent.threadPoolMax': '16',
      'agent.threadPoolQueue': '32',
      'ws.idleTimeoutMs': '60000',
    };
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (rows[key] != null) return { id: 1, settingKey: key, value: rows[key], category: '运行参数', editable: 1 };
      return null;
    });
    const cfg = await service().getAgentRuntimeConfig();
    expect(cfg).toEqual({ threadPoolSize: 8, threadPoolMax: 16, threadPoolQueue: 32, wsIdleTimeoutMs: 60000 });
  });

  it('getNotificationTuningConfigAppliesDefaultsAndReadsValues', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    expect(await service().getNotificationTuningConfig()).toEqual({ workerDelayMs: 30000, batchSize: 100, maxAttempts: 4 });

    const rows: Record<string, string> = {
      'notify.workerDelayMs': '5000',
      'notify.batchSize': '20',
      'notify.maxAttempts': '6',
    };
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (rows[key] != null) return { id: 1, settingKey: key, value: rows[key], category: '运行参数', editable: 1 };
      return null;
    });
    expect(await service().getNotificationTuningConfig()).toEqual({ workerDelayMs: 5000, batchSize: 20, maxAttempts: 6 });
  });

  it('updateRejectsInvalidRuntimeTuningValues', async () => {
    for (const key of ['agent.threadPoolSize', 'ws.idleTimeoutMs', 'notify.workerDelayMs', 'notify.batchSize', 'notify.maxAttempts']) {
      vi.mocked(mapper.findByKey).mockResolvedValue(setting(key, '运行参数', 1));
      await expect(service().update(key, '0')).rejects.toThrow(/正整数/);
      await expect(service().update(key, 'abc')).rejects.toThrow(/正整数/);
    }
  });

  it('updateRejectsInvalidPayloadTriggerBytes', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('harness.compaction.triggerPayloadBytes', '运行参数', 1));
    await expect(service().update('harness.compaction.triggerPayloadBytes', '-1')).rejects.toThrow(/非负整数/);
    await expect(service().update('harness.compaction.triggerPayloadBytes', 'abc')).rejects.toThrow(/非负整数/);
  });

  it('getHarnessTuningConfigAppliesDefaults', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    const cfg = await service().getHarnessTuningConfig();
    expect(cfg).toEqual({
      compaction: { enabled: true, contextWindowTokens: 256000, triggerRatio: 0.8, triggerPayloadBytes: 41943040, maxSummaryTokens: 12000, loopMidwayCompact: true },
      llm: { rateLimitMaxRetries: 10, rateLimitRetryDelaySeconds: 2, rateLimitMaxRetryDelaySeconds: 30, callTimeoutSeconds: 120, httpCallTimeoutSeconds: 180, streamIdleTimeoutSeconds: 300, anthropicAutoCache: true, anthropicCacheTtl: '5m' },
      webPage: { connectTimeout: 10000, readTimeout: 30000, maxRawBytes: 1048576, maxOutputLength: 50000, userAgent: 'Mozilla/5.0 (compatible; AgentWorkbench/1.0)' },
      shell: { maxSessionsPerConversation: 30, sessionIdleTimeoutMinutes: 30, sessionMaxLifetimeHours: 2 },
    });
  });

  it('getHarnessTuningConfigReadsStoredValues', async () => {
    const rows: Record<string, string> = {
      'harness.compaction.enabled': 'false',
      'harness.compaction.contextWindowTokens': '128000',
      'harness.compaction.triggerRatio': '0.9',
      'harness.llm.callTimeoutSeconds': '60',
      'harness.webPage.userAgent': 'TestUA/2.0',
      'harness.shell.maxSessionsPerConversation': '8',
    };
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (rows[key] != null) return { id: 1, settingKey: key, value: rows[key], category: '运行参数', editable: 1 };
      return null;
    });
    const cfg = await service().getHarnessTuningConfig();
    expect(cfg.compaction.enabled).toBe(false);
    expect(cfg.compaction.contextWindowTokens).toBe(128000);
    expect(cfg.compaction.triggerRatio).toBe(0.9);
    expect(cfg.llm.callTimeoutSeconds).toBe(60);
    expect(cfg.webPage.userAgent).toBe('TestUA/2.0');
    expect(cfg.shell.maxSessionsPerConversation).toBe(8);
  });

  it('getHarnessTuningConfigReadsAnthropicCacheSettings', async () => {
    const rows: Record<string, string> = {
      'harness.llm.anthropicAutoCache': 'false',
      'harness.llm.anthropicCacheTtl': '1h',
    };
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (rows[key] != null) return { id: 1, settingKey: key, value: rows[key], category: '运行参数', editable: 1 };
      return null;
    });
    const cfg = await service().getHarnessTuningConfig();
    expect(cfg.llm.anthropicAutoCache).toBe(false);
    expect(cfg.llm.anthropicCacheTtl).toBe('1h');
  });

  it('getHarnessTuningConfigFallsBackForInvalidAnthropicCacheTtl', async () => {
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => (
      key === 'harness.llm.anthropicCacheTtl'
        ? { id: 1, settingKey: key, value: '2h', category: '运行参数', editable: 1 }
        : null
    ));
    const cfg = await service().getHarnessTuningConfig();
    expect(cfg.llm.anthropicCacheTtl).toBe('5m');
    expect(cfg.llm.anthropicAutoCache).toBe(true);
  });

  it('updateRejectsInvalidAnthropicCacheValues', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('harness.llm.anthropicCacheTtl', '运行参数', 1));
    await expect(service().update('harness.llm.anthropicCacheTtl', '2h')).rejects.toThrow(/5m 或 1h/);
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('harness.llm.anthropicAutoCache', '运行参数', 1));
    await expect(service().update('harness.llm.anthropicAutoCache', 'yes')).rejects.toThrow(/true 或 false/);
  });

  it('getHarnessTuningConfigReadsMixedCaseBoolValues', async () => {
    // update 校验对开关值大小写不敏感（'True' 能写入），读取侧必须同口径解析，
    // 否则写进去的值会被回落成默认值，表现为「保存了但不生效」。
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => (
      key === 'harness.llm.anthropicAutoCache'
        ? { id: 1, settingKey: key, value: 'False', category: '运行参数', editable: 1 }
        : null
    ));
    const cfg = await service().getHarnessTuningConfig();
    expect(cfg.llm.anthropicAutoCache).toBe(false);
  });

  it('updateRejectsInvalidHarnessTuningValues', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('harness.compaction.contextWindowTokens', '运行参数', 1));
    await expect(service().update('harness.compaction.contextWindowTokens', '0')).rejects.toThrow(/正整数/);
    await expect(service().update('harness.compaction.contextWindowTokens', 'abc')).rejects.toThrow(/正整数/);
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('harness.compaction.triggerRatio', '运行参数', 1));
    await expect(service().update('harness.compaction.triggerRatio', '1.5')).rejects.toThrow(/0~1/);
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('harness.compaction.enabled', '运行参数', 1));
    await expect(service().update('harness.compaction.enabled', 'yes')).rejects.toThrow(/true 或 false/);
  });

  it('userModelPreference.enabled 只接受 true/false（迁移值 true 可原样保存）', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('userModelPreference.enabled', 'Agent 与模型', 1));
    await expect(service().update('userModelPreference.enabled', 'yes')).rejects.toThrow(/true 或 false/);
    await expect(service().update('userModelPreference.enabled', '1')).rejects.toThrow(/true 或 false/);
    await expect(service().update('userModelPreference.enabled', 'true')).resolves.toBeTruthy();
  });

  it('getOssConfigReturnsNullWhenUnconfigured', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    expect(await service().getOssConfig()).toBeNull();
  });

  it('getOssConfigReturnsFullConfigWhenSet', async () => {
    const rows: Record<string, string> = {
      'oss.region': 'cn-hangzhou',
      'oss.accessKeyId': 'ak',
      'oss.accessKeySecret': encryptAesGcmNonNull('sk', 'test-secret-key'),
      'oss.bucket': 'bucket',
    };
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (rows[key] != null) return { id: 1, settingKey: key, value: rows[key], category: '集成配置', editable: 1 };
      return null;
    });
    const svc = new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime }, 'test-secret-key');
    const cfg = await svc.getOssConfig();
    expect(cfg).not.toBeNull();
    expect(cfg).toEqual({ region: 'cn-hangzhou', accessKeyId: 'ak', accessKeySecret: 'sk', bucket: 'bucket' });
    // 废弃的 oss.sts.* 行不再参与配置读取（多云预签名直传，V201）
    expect(await svc.getCosConfig()).toBeNull();
    expect(await svc.getObsConfig()).toBeNull();
  });

  it('getCosConfigAndGetObsConfigReadSecretsWhenSet', async () => {
    const rows: Record<string, string> = {
      'cos.region': 'ap-guangzhou',
      'cos.secretId': 'sid',
      'cos.secretKey': encryptAesGcmNonNull('skey', 'test-secret-key'),
      'cos.bucket': 'b-1250000000',
      'obs.endpoint': 'obs.cn-north-4.myhuaweicloud.com',
      'obs.accessKeyId': 'oak',
      'obs.accessKeySecret': encryptAesGcmNonNull('osk', 'test-secret-key'),
      'obs.bucket': 'ob',
    };
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (rows[key] != null) return { id: 1, settingKey: key, value: rows[key], category: '集成配置', editable: 1 };
      return null;
    });
    const svc = new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime }, 'test-secret-key');
    expect(await svc.getCosConfig()).toEqual({ region: 'ap-guangzhou', secretId: 'sid', secretKey: 'skey', bucket: 'b-1250000000' });
    expect(await svc.getObsConfig()).toEqual({ endpoint: 'obs.cn-north-4.myhuaweicloud.com', accessKeyId: 'oak', accessKeySecret: 'osk', bucket: 'ob' });
  });

  it('getUploadConfigKeepsObjectStorageModesAndFallsBackToLocal', async () => {
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (key !== 'upload.storageMode') return null;
      return null;
    });
    for (const [raw, expected] of [['oss', 'oss'], ['cos', 'cos'], ['obs', 'obs'], ['local', 'local'], ['s3', 'local'], ['', 'local']] as Array<[string, string]>) {
      vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
        if (key !== 'upload.storageMode') return null;
        return { id: 1, settingKey: key, value: raw, category: '集成配置', editable: 1 };
      });
      const cfg = await service().getUploadConfig();
      expect(cfg.storageMode, `raw=${raw}`).toBe(expected);
    }
  });

  it('getLdapConfigReadsEnabledFlag', async () => {
    const rows: Record<string, string> = {
      'auth.ldap.enabled': 'true',
      'auth.ldap.url': 'ldap://example.test:389',
      'auth.ldap.baseDn': 'dc=example,dc=test',
      'auth.ldap.userDn': 'cn=admin,dc=example,dc=test',
    };
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (rows[key] != null) return { id: 1, settingKey: key, value: rows[key], category: '集成配置', editable: 1 };
      return null;
    });
    const cfg = await service().getLdapConfig();
    expect(cfg.enabled).toBe(true);
    expect(cfg.url).toBe('ldap://example.test:389');
    expect(cfg.userSearchBase).toBe('ou=users');
  });

  it('updateBatchValidatesAllBeforeApplying', async () => {
    const okRow = setting('upload.storageMode', '集成配置', 1);
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (key === 'upload.storageMode') return okRow;
      return null;
    });
    await expect(service().updateBatch([
      { key: 'upload.storageMode', value: 'oss' },
      { key: 'missing.key', value: 'x' },
    ])).rejects.toThrow(/不存在/);
    expect(mapper.updateById).not.toHaveBeenCalled();
  });

  it('updateBatchWriteFailurePropagatesSoTransactionCanRollback', async () => {
    // 写入阶段抛错必须向上传播，由 transaction 回滚前 N-1 条，不得吞成部分成功
    const rowA = setting('upload.storageMode', '集成配置', 1);
    const rowB = setting('audit.retentionDays', '审计', 1);
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => {
      if (key === 'upload.storageMode') return { ...rowA };
      if (key === 'audit.retentionDays') return { ...rowB };
      return null;
    });
    let calls = 0;
    vi.mocked(mapper.updateById).mockImplementation(async () => {
      calls += 1;
      if (calls === 2) throw new Error('db down');
    });
    await expect(service().updateBatch([
      { key: 'upload.storageMode', value: 'oss' },
      { key: 'audit.retentionDays', value: '365' },
    ])).rejects.toThrow('db down');
    expect(mapper.transaction).toHaveBeenCalled();
  });
});

describe('SystemSettingService 邮件 SMTP 配置（V162）', () => {
  const mapper: SystemSettingRepository = {
    list: vi.fn(),
    findByKey: vi.fn(),
    updateById: vi.fn(),
    transaction: vi.fn(async (fn: (repo: SystemSettingRepository) => Promise<unknown>) => fn(mapper)),
  };
  const agentLookup: AgentLookup = { findById: vi.fn() };
  const modelLookup: ModelLookup = { findById: vi.fn() };
  const runtime = { workspaceRoot: '/workspace', skillsDir: '/skills' };

  function service(secretKey = ''): SystemSettingService {
    return new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime }, secretKey);
  }

  function emailRow(key: string, value: string | null, isSecret = 0): SystemSetting {
    return { id: 1, settingKey: key, value, category: '通知与消息', editable: 1, isSecret };
  }

  function mockRows(rows: Record<string, SystemSetting | null>): void {
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => rows[key] ?? null);
  }

  const fullRows = (): Record<string, SystemSetting | null> => ({
    'notify.email.enabled': emailRow('notify.email.enabled', '1'),
    'notify.email.smtpHost': emailRow('notify.email.smtpHost', 'smtp.example.com'),
    'notify.email.smtpPort': emailRow('notify.email.smtpPort', '587'),
    'notify.email.smtpSecure': emailRow('notify.email.smtpSecure', '0'),
    'notify.email.smtpUser': emailRow('notify.email.smtpUser', 'sender@example.com'),
    'notify.email.smtpPassword': emailRow('notify.email.smtpPassword', encryptAesGcmNonNull('smtp-pass', 'unit-secret'), 1),
    'notify.email.fromAddr': emailRow('notify.email.fromAddr', 'noreply@example.com'),
  });

  beforeEach(() => {
    vi.mocked(mapper.findByKey).mockReset();
    vi.mocked(mapper.updateById).mockReset();
    vi.mocked(mapper.transaction).mockClear();
  });

  it('getEmailSmtpConfig：缺行回落默认值（端口 465 / 隐式 TLS / 关闭）', async () => {
    mockRows({});
    const cfg = await service().getEmailSmtpConfig();
    expect(cfg).toEqual({
      enabled: false, smtpHost: '', smtpPort: 465, smtpUser: '', smtpPassword: '', fromAddr: '', useTls: true,
    });
  });

  it('getEmailSmtpConfig：读取已存值并解密密码', async () => {
    mockRows(fullRows());
    const cfg = await service('unit-secret').getEmailSmtpConfig();
    expect(cfg).toEqual({
      enabled: true,
      smtpHost: 'smtp.example.com',
      smtpPort: 587,
      smtpUser: 'sender@example.com',
      smtpPassword: 'smtp-pass',
      fromAddr: 'noreply@example.com',
      useTls: false,
    });
  });

  it('getEmailSmtpConfig：端口越界回落默认 465', async () => {
    mockRows({ ...fullRows(), 'notify.email.smtpPort': emailRow('notify.email.smtpPort', '70000') });
    const cfg = await service('unit-secret').getEmailSmtpConfig();
    expect(cfg.smtpPort).toBe(465);
  });

  it('emailSmtpEnabled 反映开关行', async () => {
    mockRows({ 'notify.email.enabled': emailRow('notify.email.enabled', 'true') });
    expect(await service().emailSmtpEnabled()).toBe(true);
    mockRows({ 'notify.email.enabled': emailRow('notify.email.enabled', '0') });
    expect(await service().emailSmtpEnabled()).toBe(false);
    mockRows({});
    expect(await service().emailSmtpEnabled()).toBe(false);
  });

  it('保存校验：端口越界 / 发件人格式 / TLS 开关值', async () => {
    mockRows({ ...fullRows() });
    await expect(service().update('notify.email.smtpPort', '70000')).rejects.toThrow(/1-65535/);
    await expect(service().update('notify.email.smtpPort', 'abc')).rejects.toThrow(/1-65535/);
    await expect(service().update('notify.email.fromAddr', 'not-an-email')).rejects.toThrow(/邮箱格式/);
    await expect(service().update('notify.email.smtpSecure', 'yes')).rejects.toThrow(/TLS 开关/);
    expect(mapper.updateById).not.toHaveBeenCalled();
  });

  it('组校验：enabled=1 时清空 host 被拒绝', async () => {
    mockRows(fullRows());
    await expect(service().update('notify.email.smtpHost', '')).rejects.toThrow(/SMTP 服务器地址/);
  });

  it('组校验：enabled=1 时缺发件人被拒绝', async () => {
    mockRows({ ...fullRows(), 'notify.email.fromAddr': emailRow('notify.email.fromAddr', null) });
    await expect(service().update('notify.email.fromAddr', '')).rejects.toThrow(/发件人地址/);
  });

  it('组校验：enabled=1 时端口留空被拒绝', async () => {
    mockRows({ ...fullRows(), 'notify.email.smtpPort': emailRow('notify.email.smtpPort', null) });
    await expect(service().update('notify.email.smtpPort', '')).rejects.toThrow(/SMTP 端口/);
  });

  it('组校验：关闭开关时留空 host/fromAddr 放行', async () => {
    mockRows({
      'notify.email.enabled': emailRow('notify.email.enabled', '0'),
      'notify.email.smtpHost': emailRow('notify.email.smtpHost', null),
      'notify.email.fromAddr': emailRow('notify.email.fromAddr', null),
    });
    await expect(service().update('notify.email.smtpHost', '')).resolves.toBeDefined();
  });

  it('组校验：batch 同批保存 enabled+host+port+fromAddr 成功（顺序无关）', async () => {
    mockRows({
      'notify.email.enabled': emailRow('notify.email.enabled', '0'),
      'notify.email.smtpHost': emailRow('notify.email.smtpHost', null),
      'notify.email.smtpPort': emailRow('notify.email.smtpPort', '465'),
      'notify.email.fromAddr': emailRow('notify.email.fromAddr', null),
    });
    const result = await service().updateBatch([
      { key: 'notify.email.enabled', value: 'true' },
      { key: 'notify.email.smtpHost', value: 'smtp.example.com' },
      { key: 'notify.email.smtpPort', value: '587' },
      { key: 'notify.email.fromAddr', value: 'noreply@example.com' },
    ]);
    expect(result).toHaveLength(4);
    expect(mapper.updateById).toHaveBeenCalledTimes(4);
  });

  it('组校验：batch 启用但缺 host 整体失败且不落库', async () => {
    mockRows({
      'notify.email.enabled': emailRow('notify.email.enabled', '0'),
      'notify.email.smtpHost': emailRow('notify.email.smtpHost', null),
      'notify.email.smtpPort': emailRow('notify.email.smtpPort', '465'),
    });
    await expect(service().updateBatch([
      { key: 'notify.email.enabled', value: 'true' },
      { key: 'notify.email.smtpPort', value: '587' },
    ])).rejects.toThrow(/SMTP 服务器地址/);
    expect(mapper.updateById).not.toHaveBeenCalled();
  });

  it('密码行加密存储：secret 未提交（null）不修改', async () => {
    mockRows(fullRows());
    const updated = await service('unit-secret').update('notify.email.smtpPassword', null);
    expect(updated.value).toBe('******');
    expect(mapper.updateById).not.toHaveBeenCalled();
  });

  it('密码行加密存储：新密码加密落库', async () => {
    mockRows(fullRows());
    await service('unit-secret').update('notify.email.smtpPassword', 'new-pass');
    const written = vi.mocked(mapper.updateById).mock.calls[0][0];
    expect(written.value).not.toBe('new-pass');
    const decrypted = await service('unit-secret').getEmailSmtpConfig();
    expect(decrypted.smtpPassword).toBe('new-pass');
  });
});

describe('SystemSettingService 自定义 HTTP 工具设置项（V163）', () => {
  const mapper: SystemSettingRepository = {
    list: vi.fn(),
    findByKey: vi.fn(),
    updateById: vi.fn(),
    transaction: vi.fn(async (fn: (repo: SystemSettingRepository) => Promise<unknown>) => fn(mapper)),
  };
  const agentLookup: AgentLookup = { findById: vi.fn() };
  const modelLookup: ModelLookup = { findById: vi.fn() };

  function service(): SystemSettingService {
    return new SystemSettingService(mapper, agentLookup, modelLookup, { workspaceRoot: '/ws', skillsDir: '/skills' });
  }

  function setting(key: string, value: string): SystemSetting {
    return { id: 1, settingKey: key, category: '自定义 HTTP 工具', value, editable: 1 };
  }

  it('接受合法 CIDR 数组并落库', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('tools.http.privateAllowlist', '[]'));
    const updated = await service().update('tools.http.privateAllowlist', '["10.0.0.0/8","192.168.1.5"]');
    expect(updated.value).toBe('["10.0.0.0/8","192.168.1.5"]');
  });

  it('拒绝非 JSON / 非数组 / 非法 CIDR 的放行清单', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('tools.http.privateAllowlist', '[]'));
    await expect(service().update('tools.http.privateAllowlist', '10.0.0.0/8')).rejects.toThrow(/JSON 数组/);
    await expect(service().update('tools.http.privateAllowlist', '{"a":"10.0.0.0/8"}')).rejects.toThrow(/JSON 数组/);
    await expect(service().update('tools.http.privateAllowlist', '["10.0.0.0/33"]')).rejects.toThrow(/CIDR/);
    await expect(service().update('tools.http.privateAllowlist', '["example.com"]')).rejects.toThrow(/CIDR/);
    await expect(service().update('tools.http.privateAllowlist', '[1]')).rejects.toThrow(/CIDR/);
  });

  it('拒绝与环回 / 云元数据网段相交的放行清单（配了也不生效，保存时就报错）', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('tools.http.privateAllowlist', '[]'));
    await expect(service().update('tools.http.privateAllowlist', '["127.0.0.0/8"]'))
      .rejects.toThrow(/环回（127\.0\.0\.0\/8）或云元数据/);
    await expect(service().update('tools.http.privateAllowlist', '["169.254.169.254"]'))
      .rejects.toThrow(/环回（127\.0\.0\.0\/8）或云元数据/);
    await expect(service().update('tools.http.privateAllowlist', '["10.0.0.0/8","169.254.0.0/16"]'))
      .rejects.toThrow(/环回（127\.0\.0\.0\/8）或云元数据/);
    await expect(service().update('tools.http.privateAllowlist', '["10.0.0.0/8","172.16.0.0/12"]'))
      .resolves.toMatchObject({ value: '["10.0.0.0/8","172.16.0.0/12"]' });
  });

  it('getPrivateAllowlistCidrs 解析合法 CIDR，非法/缺失按空数组（失败即拒绝）', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(setting('tools.http.privateAllowlist', '["10.0.0.0/8","bogus"]'));
    await expect(service().getPrivateAllowlistCidrs()).resolves.toEqual(['10.0.0.0/8']);
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    await expect(service().getPrivateAllowlistCidrs()).resolves.toEqual([]);
  });
});

describe('SystemSettingService 菜单可见性（V182）', () => {
  const mapper: SystemSettingRepository = {
    list: vi.fn(),
    findByKey: vi.fn(),
    updateById: vi.fn(),
    transaction: vi.fn(async (fn: (repo: SystemSettingRepository) => Promise<unknown>) => fn(mapper)),
  };
  const agentLookup: AgentLookup = { findById: vi.fn() };
  const modelLookup: ModelLookup = { findById: vi.fn() };

  function service(): SystemSettingService {
    return new SystemSettingService(mapper, agentLookup, modelLookup, { workspaceRoot: '/ws', skillsDir: '/skills' });
  }

  function row(value: string | null): SystemSetting {
    return { id: 1, settingKey: ADMIN_MENU_HIDDEN_KEY, category: '管理后台', value, editable: 1 };
  }

  beforeEach(() => {
    vi.mocked(mapper.findByKey).mockReset();
    vi.mocked(mapper.updateById).mockReset();
  });

  it('parseAdminMenuHidden：缺行 / 空值 / 坏数据一律按全部显示', () => {
    expect(parseAdminMenuHidden(null)).toEqual([]);
    expect(parseAdminMenuHidden(undefined)).toEqual([]);
    expect(parseAdminMenuHidden('')).toEqual([]);
    expect(parseAdminMenuHidden('   ')).toEqual([]);
    expect(parseAdminMenuHidden('not-json')).toEqual([]);
    expect(parseAdminMenuHidden('{}')).toEqual([]);
    expect(parseAdminMenuHidden('"abc"')).toEqual([]);
    expect(parseAdminMenuHidden('[1, true, null, { "a": 1 }]')).toEqual([]);
  });

  it('parseAdminMenuHidden：忽略空白项与非 / 开头项，去重并保序', () => {
    expect(parseAdminMenuHidden('["/dingtalk-bots", "/openapi-calls", "/dingtalk-bots", "", "  ", "agents", 1]'))
      .toEqual(['/dingtalk-bots', '/openapi-calls']);
    expect(parseAdminMenuHidden('[" /sessions "]')).toEqual(['/sessions']);
  });

  it('getAdminMenuHidden：缺行 / 空值 / 坏 JSON 都返回空数组', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    await expect(service().getAdminMenuHidden()).resolves.toEqual([]);
    vi.mocked(mapper.findByKey).mockResolvedValue(row(''));
    await expect(service().getAdminMenuHidden()).resolves.toEqual([]);
    vi.mocked(mapper.findByKey).mockResolvedValue(row('oops'));
    await expect(service().getAdminMenuHidden()).resolves.toEqual([]);
  });

  it('getAdminMenuHidden：返回合法隐藏列表', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(row('["/dingtalk-bots"]'));
    await expect(service().getAdminMenuHidden()).resolves.toEqual(['/dingtalk-bots']);
  });

  it('update：接受 JSON 数组、空串与 []（恢复默认）', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(row('[]'));
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, '["/dingtalk-bots","/openapi-calls"]'))
      .resolves.toMatchObject({ value: '["/dingtalk-bots","/openapi-calls"]' });
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, '[]')).resolves.toBeDefined();
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, '')).resolves.toBeDefined();
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, null)).resolves.toBeDefined();
  });

  it('update：拒绝非 JSON / 非数组 / 非字符串元素 / 非 / 开头元素', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(row('[]'));
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, 'dingtalk')).rejects.toThrow(/JSON 数组/);
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, '{}')).rejects.toThrow(/JSON 数组/);
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, '[1]')).rejects.toThrow(/以 \/ 开头/);
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, '["agents"]')).rejects.toThrow(/以 \/ 开头/);
    expect(mapper.updateById).not.toHaveBeenCalled();
  });

  it('update：禁止隐藏「系统设置」（含前后空白变体）', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(row('[]'));
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, '["/settings"]')).rejects.toThrow(/不可隐藏/);
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, '[" /settings "]')).rejects.toThrow(/不可隐藏/);
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, '["/settings "]')).rejects.toThrow(/不可隐藏/);
    expect(mapper.updateById).not.toHaveBeenCalled();
  });

  it('update：最多 64 项（重复项去重后计数）', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(row('[]'));
    const exactly64 = JSON.stringify(Array.from({ length: 64 }, (_, i) => `/menu-${i}`));
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, exactly64)).resolves.toBeDefined();
    const over65 = JSON.stringify([...Array.from({ length: 64 }, (_, i) => `/menu-${i}`), '/one-more']);
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, over65)).rejects.toThrow(/最多 64 项/);
    const duplicate65 = JSON.stringify(Array.from({ length: 65 }, () => '/same'));
    await expect(service().update(ADMIN_MENU_HIDDEN_KEY, duplicate65)).resolves.toBeDefined();
  });
});

describe('SystemSettingService 清理时效与录制开关（V202）', () => {
  const mapper: SystemSettingRepository = {
    list: vi.fn(),
    findByKey: vi.fn(),
    updateById: vi.fn(),
    transaction: vi.fn(async (fn: (repo: SystemSettingRepository) => Promise<unknown>) => fn(mapper)),
  };
  const agentLookup: AgentLookup = { findById: vi.fn() };
  const modelLookup: ModelLookup = { findById: vi.fn() };
  const runtime = { workspaceRoot: '/workspace', skillsDir: '/skills' };
  function service(): SystemSettingService {
    return new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime });
  }
  const row = (value: string | null) => ({ ...setting('harness.cleanup.browserReplayTtlDays', '运行环境', 1), value });
  const shellRow = (value: string | null) => ({ ...setting('harness.cleanup.shellOutputMaxAgeDays', '运行环境', 1), value });

  beforeEach(() => {
    vi.mocked(mapper.findByKey).mockReset();
  });

  it('录制开关：仅 true/1 为开启，缺省关闭', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    expect(await service().getBrowserLiveRecordEnabled()).toBe(false);
    vi.mocked(mapper.findByKey).mockResolvedValue({ ...setting('browserLive.recordEnabled', '运行环境', 1), value: '1' });
    expect(await service().getBrowserLiveRecordEnabled()).toBe(true);
    vi.mocked(mapper.findByKey).mockResolvedValue({ ...setting('browserLive.recordEnabled', '运行环境', 1), value: '0' });
    expect(await service().getBrowserLiveRecordEnabled()).toBe(false);
  });

  it('回放 TTL：未设置回落 7；0=关闭透传；非法回落 7；>365 钳到 365', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    expect(await service().getBrowserReplayTtlDays()).toBe(7);
    vi.mocked(mapper.findByKey).mockResolvedValue(row('0'));
    expect(await service().getBrowserReplayTtlDays()).toBe(0);
    vi.mocked(mapper.findByKey).mockResolvedValue(row('30'));
    expect(await service().getBrowserReplayTtlDays()).toBe(30);
    vi.mocked(mapper.findByKey).mockResolvedValue(row('-3'));
    expect(await service().getBrowserReplayTtlDays()).toBe(7);
    vi.mocked(mapper.findByKey).mockResolvedValue(row('abc'));
    expect(await service().getBrowserReplayTtlDays()).toBe(7);
    vi.mocked(mapper.findByKey).mockResolvedValue(row('10000'));
    expect(await service().getBrowserReplayTtlDays()).toBe(365);
  });

  it('执行进展播报配置：四键读齐、区间钳制、关闭返 null、读库失败 fail-open', async () => {
    const byKey = (values: Record<string, string>) =>
      vi.mocked(mapper.findByKey).mockImplementation(async (key: string) =>
        values[key] == null ? null : { ...setting(key, 'Agent 与模型', 1), value: values[key] });

    // 四行全缺：回落默认值（开关缺省开）
    byKey({});
    expect(await service().loadProgressNoteConfig()).toEqual({ silentRounds: 15, cooldownRounds: 5, maxPerExecution: 20 });

    // 合法值透传
    byKey({
      'harness.progressNote.silentRounds': '20',
      'harness.progressNote.cooldownRounds': '7',
      'harness.progressNote.maxPerExecution': '9',
    });
    expect(await service().loadProgressNoteConfig()).toEqual({ silentRounds: 20, cooldownRounds: 7, maxPerExecution: 9 });

    // 区间钳制：超上限钳到上限，0/非正整数回落默认
    byKey({
      'harness.progressNote.silentRounds': '999',
      'harness.progressNote.cooldownRounds': '0',
      'harness.progressNote.maxPerExecution': 'abc',
    });
    expect(await service().loadProgressNoteConfig()).toEqual({ silentRounds: 100, cooldownRounds: 5, maxPerExecution: 20 });

    // 开关显式关闭：返回 null（agent-loop 见 null 整体短路）
    byKey({ 'harness.progressNote.enabled': 'false' });
    expect(await service().loadProgressNoteConfig()).toBeNull();
    byKey({ 'harness.progressNote.enabled': '0' });
    expect(await service().loadProgressNoteConfig()).toBeNull();

    // 读库失败：fail-open 按默认启用（播报是展示增益，一次抖动不该永久关停）
    vi.mocked(mapper.findByKey).mockImplementation(async () => { throw new Error('db down'); });
    expect(await service().loadProgressNoteConfig()).toEqual({ silentRounds: 15, cooldownRounds: 5, maxPerExecution: 20 });
  });

  it('shell 输出 TTL：与回放 TTL 同钳制口径', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(shellRow(null));
    expect(await service().getShellOutputMaxAgeDays()).toBe(7);
    vi.mocked(mapper.findByKey).mockResolvedValue(shellRow('0'));
    expect(await service().getShellOutputMaxAgeDays()).toBe(0);
    vi.mocked(mapper.findByKey).mockResolvedValue(shellRow('999'));
    expect(await service().getShellOutputMaxAgeDays()).toBe(365);
  });
});

describe('SystemSettingService 浏览器回放归档（技术方案 2026-11-30）', () => {
  const mapper: SystemSettingRepository = {
    list: vi.fn(),
    findByKey: vi.fn(),
    updateById: vi.fn(),
    transaction: vi.fn(async (fn: (repo: SystemSettingRepository) => Promise<unknown>) => fn(mapper)),
  };
  const agentLookup: AgentLookup = { findById: vi.fn() };
  const modelLookup: ModelLookup = { findById: vi.fn() };
  const runtime = { workspaceRoot: '/workspace', skillsDir: '/skills' };
  const secretKey = 'archive-unit-secret';
  const secretKeys = new Set([
    'oss.accessKeySecret', 'cos.secretKey', 'obs.accessKeySecret',
  ]);

  function service(): SystemSettingService {
    return new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime }, secretKey);
  }

  function row(key: string, value: string | null): SystemSetting {
    return { id: 1, settingKey: key, value, category: '运行环境', editable: 1, isSecret: secretKeys.has(key) ? 1 : 0 };
  }

  function mockRows(values: Record<string, string | null>): void {
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => (
      values[key] === undefined ? null : row(key, values[key])
    ));
  }

  const archiveRows = (): Record<string, string | null> => ({
    [BROWSER_REPLAY_ARCHIVE_ENABLED_KEY]: 'false',
    [BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY]: 'oss',
    [BROWSER_REPLAY_ARCHIVE_BUCKET_KEY]: '',
    [BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY]: '90',
  });

  const ossRows = (): Record<string, string | null> => ({
    'oss.region': 'cn-hangzhou',
    'oss.accessKeyId': 'ak',
    'oss.accessKeySecret': encryptAesGcmNonNull('sk', secretKey),
    'oss.bucket': 'provider-bucket',
  });

  beforeEach(() => {
    vi.mocked(mapper.findByKey).mockReset();
    vi.mocked(mapper.updateById).mockReset();
    vi.mocked(mapper.transaction).mockClear();
  });

  it('getter：缺省关闭/空 provider/空 bucket/90 天；合法值读取并钳制', async () => {
    mockRows({});
    expect(await service().getBrowserReplayArchiveConfig()).toEqual({
      enabled: false, provider: null, bucket: null, extraRetentionDays: 90,
    });

    mockRows({
      ...archiveRows(),
      [BROWSER_REPLAY_ARCHIVE_ENABLED_KEY]: ' TRUE ',
      [BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY]: ' obs ',
      [BROWSER_REPLAY_ARCHIVE_BUCKET_KEY]: ' archive-bucket ',
      [BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY]: '999',
    });
    expect(await service().getBrowserReplayArchiveConfig()).toEqual({
      enabled: true, provider: 'obs', bucket: 'archive-bucket', extraRetentionDays: 365,
    });

    mockRows({
      ...archiveRows(),
      [BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY]: 's3',
      [BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY]: '0',
    });
    expect(await service().getBrowserReplayArchiveConfig()).toEqual({
      enabled: false, provider: null, bucket: null, extraRetentionDays: 90,
    });
  });

  it('getArchiveStorageConfig：只配归档 bucket 也可用；留空回落 provider bucket；缺凭证返回 null', async () => {
    mockRows({ ...ossRows(), 'oss.bucket': '' });
    expect(await service().getArchiveStorageConfig('oss', ' archive-bucket ')).toEqual({
      region: 'cn-hangzhou', accessKeyId: 'ak', accessKeySecret: 'sk', bucket: 'archive-bucket',
    });
    expect(await service().getArchiveStorageConfig('oss', '   ')).toBeNull();

    mockRows({ ...ossRows(), 'oss.bucket': ' provider-bucket ' });
    expect(await service().getArchiveStorageConfig('oss', '')).toEqual({
      region: 'cn-hangzhou', accessKeyId: 'ak', accessKeySecret: 'sk', bucket: 'provider-bucket',
    });

    mockRows({ ...ossRows(), 'oss.accessKeySecret': null });
    expect(await service().getArchiveStorageConfig('oss', 'archive-bucket')).toBeNull();
  });

  it('getArchiveStorageConfig：COS/OBS 使用各自凭证字段并解密 secret', async () => {
    mockRows({
      'cos.region': 'ap-guangzhou',
      'cos.secretId': 'sid',
      'cos.secretKey': encryptAesGcmNonNull('cos-secret', secretKey),
      'cos.bucket': 'cos-provider',
      'obs.endpoint': 'obs.cn-north-4.myhuaweicloud.com',
      'obs.accessKeyId': 'oak',
      'obs.accessKeySecret': encryptAesGcmNonNull('obs-secret', secretKey),
      'obs.bucket': 'obs-provider',
    });
    expect(await service().getArchiveStorageConfig('cos', 'cos-archive')).toEqual({
      region: 'ap-guangzhou', secretId: 'sid', secretKey: 'cos-secret', bucket: 'cos-archive',
    });
    expect(await service().getArchiveStorageConfig('obs', '')).toEqual({
      endpoint: 'obs.cn-north-4.myhuaweicloud.com', accessKeyId: 'oak', accessKeySecret: 'obs-secret', bucket: 'obs-provider',
    });
  });

  it('TTL=0：单 key 与 batch 均允许 [0,365]，其它 Days 键仍拒绝 0', async () => {
    mockRows({
      [BROWSER_REPLAY_TTL_DAYS_KEY]: '7',
      'audit.retentionDays': '20',
    });
    await expect(service().update(BROWSER_REPLAY_TTL_DAYS_KEY, '0')).resolves.toMatchObject({ value: '0' });
    await expect(service().updateBatch([{ key: BROWSER_REPLAY_TTL_DAYS_KEY, value: '0' }])).resolves.toHaveLength(1);
    for (const value of ['-1', '366', '1.5', 'abc']) {
      await expect(service().update(BROWSER_REPLAY_TTL_DAYS_KEY, value)).rejects.toThrow(/0-365/);
    }
    await expect(service().update('audit.retentionDays', '0')).rejects.toThrow(/正整数/);
  });

  it('enabled 种子 false 原样回存；true/false 接受，1 拒绝', async () => {
    mockRows({ ...archiveRows(), ...ossRows() });
    await expect(service().update(BROWSER_REPLAY_ARCHIVE_ENABLED_KEY, 'false')).resolves.toMatchObject({ value: 'false' });
    await expect(service().update(BROWSER_REPLAY_ARCHIVE_ENABLED_KEY, 'true')).resolves.toMatchObject({ value: 'true' });
    await expect(service().update(BROWSER_REPLAY_ARCHIVE_ENABLED_KEY, '1')).rejects.toThrow(/true 或 false/);
  });

  it('组校验：缺 provider 拒绝开启；只配归档 bucket 允许；空白 bucket 回落 provider bucket', async () => {
    mockRows({ ...archiveRows(), [BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY]: null });
    await expect(service().update(BROWSER_REPLAY_ARCHIVE_ENABLED_KEY, 'true')).rejects.toThrow(/选择归档存储/);

    mockRows({
      ...archiveRows(),
      ...ossRows(),
      'oss.bucket': '',
      [BROWSER_REPLAY_ARCHIVE_BUCKET_KEY]: 'archive-bucket',
    });
    await expect(service().update(BROWSER_REPLAY_ARCHIVE_ENABLED_KEY, 'true')).resolves.toMatchObject({ value: 'true' });

    mockRows({ ...archiveRows(), ...ossRows(), [BROWSER_REPLAY_ARCHIVE_BUCKET_KEY]: '   ' });
    await expect(service().update(BROWSER_REPLAY_ARCHIVE_ENABLED_KEY, 'true')).resolves.toMatchObject({ value: 'true' });
  });

  it('组校验：batch 同批写 provider 凭证可开启；缺有效 bucket 整体失败且不落库', async () => {
    mockRows({
      ...archiveRows(),
      [BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY]: null,
      [BROWSER_REPLAY_ARCHIVE_BUCKET_KEY]: 'archive-bucket',
      'oss.region': null,
      'oss.accessKeyId': null,
      'oss.accessKeySecret': null,
      'oss.bucket': null,
    });
    await expect(service().updateBatch([
      { key: BROWSER_REPLAY_ARCHIVE_ENABLED_KEY, value: 'true' },
      { key: BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY, value: 'oss' },
      { key: 'oss.region', value: 'cn-hangzhou' },
      { key: 'oss.accessKeyId', value: 'ak' },
      { key: 'oss.accessKeySecret', value: 'sk' },
    ])).resolves.toHaveLength(5);
    expect(mapper.updateById).toHaveBeenCalledTimes(5);

    vi.mocked(mapper.updateById).mockReset();
    mockRows({
      ...archiveRows(),
      [BROWSER_REPLAY_ARCHIVE_BUCKET_KEY]: '',
      ...ossRows(),
      'oss.bucket': '',
    });
    await expect(service().updateBatch([
      { key: BROWSER_REPLAY_ARCHIVE_ENABLED_KEY, value: 'true' },
    ])).rejects.toThrow(/Bucket/);
    expect(mapper.updateById).not.toHaveBeenCalled();
  });

  it('组校验：额外保留天数越界/清空拒绝；关闭状态允许保留不完整配置', async () => {
    mockRows({ ...archiveRows(), ...ossRows(), [BROWSER_REPLAY_ARCHIVE_ENABLED_KEY]: 'true' });
    for (const value of ['0', '366', '1.5', 'abc', '']) {
      await expect(service().update(BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY, value)).rejects.toThrow(/1-365/);
    }

    mockRows({ ...archiveRows(), [BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY]: null });
    await expect(service().update(BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY, '')).resolves.toMatchObject({ value: '' });
    await expect(service().update(BROWSER_REPLAY_ARCHIVE_ENABLED_KEY, 'false')).resolves.toMatchObject({ value: 'false' });
  });

  it('组校验：开启时清空 provider bucket 且无归档 bucket 被拒绝；清空归档 bucket 可回落', async () => {
    mockRows({
      ...archiveRows(),
      ...ossRows(),
      [BROWSER_REPLAY_ARCHIVE_ENABLED_KEY]: 'true',
      [BROWSER_REPLAY_ARCHIVE_BUCKET_KEY]: 'archive-bucket',
    });
    await expect(service().update(BROWSER_REPLAY_ARCHIVE_BUCKET_KEY, '')).resolves.toMatchObject({ value: '' });
    mockRows({
      ...archiveRows(),
      ...ossRows(),
      [BROWSER_REPLAY_ARCHIVE_ENABLED_KEY]: 'true',
      [BROWSER_REPLAY_ARCHIVE_BUCKET_KEY]: '',
    });
    await expect(service().update('oss.bucket', '')).rejects.toThrow(/Bucket/);
  });
});

describe('SystemSettingService 会话搜索阈值（V245「会话搜索」卡片）', () => {
  const mapper: SystemSettingRepository = {
    list: vi.fn(),
    findByKey: vi.fn(),
    updateById: vi.fn(),
    transaction: vi.fn(async (fn: (repo: SystemSettingRepository) => Promise<unknown>) => fn(mapper)),
  };
  const agentLookup: AgentLookup = { findById: vi.fn() };
  const modelLookup: ModelLookup = { findById: vi.fn() };
  const runtime = { workspaceRoot: '/workspace', skillsDir: '/skills' };
  const service = () => new SystemSettingService(mapper, agentLookup, modelLookup, { ...runtime });
  const row = (settingKey: string, value: string | null): SystemSetting => ({
    id: 1, settingKey, value, category: '会话搜索', editable: 1,
  });

  beforeEach(() => {
    vi.mocked(mapper.findByKey).mockReset();
    vi.mocked(mapper.updateById).mockReset();
  });

  it('getSessionSearchLimits 每次按 key 现读五行，缺行回落默认值', async () => {
    vi.mocked(mapper.findByKey).mockResolvedValue(null);
    expect(await service().getSessionSearchLimits()).toEqual({
      maxDays: 90, scanSessions: 500, timeoutMs: 1500, concurrencyPerUser: 3, concurrencyGlobal: 5,
    });
    expect(mapper.findByKey).toHaveBeenCalledTimes(5);

    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => ({
      'session.searchMaxDays': row(key, '180'),
      'session.searchScanSessions': row(key, '1000'),
      'session.searchTimeoutMs': row(key, '3000'),
      'session.searchConcurrencyPerUser': row(key, '6'),
      'session.searchConcurrencyGlobal': row(key, '2'),
    })[key] ?? null);
    expect(await service().getSessionSearchLimits()).toEqual({
      maxDays: 180, scanSessions: 1000, timeoutMs: 3000, concurrencyPerUser: 6, concurrencyGlobal: 6,
    });
  });

  it('getSessionSearchLimits 对越界 / 非法值逐项回落默认', async () => {
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => ({
      'session.searchMaxDays': row(key, '9999'),
      'session.searchScanSessions': row(key, 'abc'),
      'session.searchTimeoutMs': row(key, ''),
      'session.searchConcurrencyPerUser': row(key, '4'),
      'session.searchConcurrencyGlobal': row(key, '9'),
    })[key] ?? null);
    expect(await service().getSessionSearchLimits()).toEqual({
      maxDays: 90, scanSessions: 500, timeoutMs: 1500, concurrencyPerUser: 4, concurrencyGlobal: 9,
    });
  });

  it.each([
    ['session.searchMaxDays', '0'], ['session.searchMaxDays', '3651'],
    ['session.searchScanSessions', '5001'],
    ['session.searchTimeoutMs', '199'], ['session.searchTimeoutMs', '10001'],
    ['session.searchConcurrencyPerUser', '0'], ['session.searchConcurrencyPerUser', '21'],
    ['session.searchConcurrencyGlobal', '51'], ['session.searchConcurrencyGlobal', '2.5'],
  ])('update 拒绝越界值 %s=%s', async (key, value) => {
    vi.mocked(mapper.findByKey).mockResolvedValue(row(key, '90'));
    await expect(service().update(key, value)).rejects.toThrow(/必须为 \d+-\d+ 之间的整数/);
    expect(mapper.updateById).not.toHaveBeenCalled();
  });

  it('update 接受区间内的值与空值（空值 = 回落默认）', async () => {
    for (const [key, value] of [
      ['session.searchMaxDays', '3650'], ['session.searchScanSessions', '1'], ['session.searchTimeoutMs', '200'],
      ['session.searchConcurrencyPerUser', '20'], ['session.searchConcurrencyGlobal', '50'], ['session.searchMaxDays', ''],
    ]) {
      vi.mocked(mapper.findByKey).mockResolvedValue(row(key, '90'));
      await expect(service().update(key, value)).resolves.toBeDefined();
    }
    expect(mapper.updateById).toHaveBeenCalledTimes(6);
  });

  it('updateBatch 对五个键同样拦截越界值并整体失败', async () => {
    vi.mocked(mapper.findByKey).mockImplementation(async (key: string) => row(key, '90'));
    await expect(service().updateBatch([
      { key: 'session.searchMaxDays', value: '30' },
      { key: 'session.searchTimeoutMs', value: '99999' },
    ])).rejects.toThrow(/之间的整数/);
    expect(mapper.updateById).not.toHaveBeenCalled();
  });
});
