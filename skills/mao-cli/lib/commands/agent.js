'use strict';

const {
  createCliError,
  requireString,
  requireNumber,
  optionalString,
  optionalNumber,
  optionalBoolean,
  parseCsv,
  parseJsonFlag,
  hasHelp,
} = require('../args');
const { request } = require('../http');
const { outputResult } = require('../output');

const HELP = `用法:
  mao agent list [--keyword <关键词>] [--include-disabled] [--missing-git-domains]
  mao agent get --id <id>
  mao agent set-enabled --id <id> --enabled true|false
  mao agent create --name <名称> --system-prompt <提示词> [--description] [--skill-names] [--experiences-json] [--suggested-questions-json] [--is-default true|false] [--default-model-id <id>] [--mcp-server-ids 1,2] [--http-tool-ids 1,2] [--git-allowed-domains a.com,b.com] [--report-issue-enabled true|false] [--experience-library-enabled true|false] [--client-visible true|false] [--visible-role-ids 3,4]
  mao agent update --id <id> [--name] [--description] [--system-prompt] [--skill-names] [--experiences-json] [--suggested-questions-json] [--is-default true|false] [--default-model-id <id>] [--mcp-server-ids 1,2] [--http-tool-ids 1,2] [--git-allowed-domains a.com,b.com] [--report-issue-enabled true|false] [--experience-library-enabled true|false] [--client-visible true|false] [--visible-role-ids 3,4]
  mao agent delete --id <id>
  mao agent experience list --agent-id <id>
  mao agent experience create --agent-id <id> --content <内容> [--sort-order] [--enabled]
  mao agent experience update --agent-id <id> --id <经验id> [--content] [--sort-order] [--enabled]
  mao agent experience delete --agent-id <id> --id <经验id>
`;

function buildAgentBody(flags, { requireCore = false } = {}) {
  const body = {};
  const name = optionalString(flags, 'name');
  const description = optionalString(flags, 'description');
  const systemPrompt = optionalString(flags, 'system-prompt');
  const skillNames = parseListOverride(flags, 'skill-names');
  const experiences = parseJsonFlag(flags, 'experiences-json');
  const suggestedQuestions = parseJsonFlag(flags, 'suggested-questions-json');
  const isDefault = optionalBoolean(flags, 'is-default');
  const defaultModelId = optionalNumber(flags, 'default-model-id');
  const mcpServerIds = parseListOverride(flags, 'mcp-server-ids');
  const httpToolIds = parseListOverride(flags, 'http-tool-ids');
  const gitAllowedDomains = parseGitDomainsOverride(flags);
  const reportIssueEnabled = optionalBoolean(flags, 'report-issue-enabled');
  const experienceLibraryEnabled = optionalBoolean(flags, 'experience-library-enabled');
  const clientVisible = optionalBoolean(flags, 'client-visible');
  const visibleRoleIds = parseVisibleRoleIds(flags);

  if (requireCore) {
    body.name = requireString(flags, 'name', 'Agent 名称');
    body.systemPrompt = requireString(flags, 'system-prompt', '角色定义');
  } else {
    if (name !== undefined) body.name = name;
    if (systemPrompt !== undefined) body.systemPrompt = systemPrompt;
  }
  if (description !== undefined) body.description = description;
  if (skillNames !== undefined) body.skillNames = skillNames;
  if (experiences !== undefined) body.experiences = experiences;
  if (suggestedQuestions !== undefined) body.suggestedQuestions = suggestedQuestions;
  if (isDefault !== undefined) body.isDefault = isDefault ? 1 : 0;
  if (defaultModelId !== undefined) body.defaultModelId = defaultModelId || null;
  if (mcpServerIds !== undefined) body.mcpServerIds = mcpServerIds.map(Number);
  if (httpToolIds !== undefined) body.httpToolIds = httpToolIds.map(Number);
  if (gitAllowedDomains !== undefined) body.gitAllowedDomains = gitAllowedDomains;
  if (reportIssueEnabled !== undefined) body.reportIssueEnabled = reportIssueEnabled;
  if (experienceLibraryEnabled !== undefined) body.experienceLibraryEnabled = experienceLibraryEnabled;
  if (clientVisible !== undefined) body.clientVisible = clientVisible;
  if (visibleRoleIds !== undefined) body.visibleRoleIds = visibleRoleIds;
  return body;
}

/**
 * 覆盖型列表参数的显式空串 = 清空（区别于 parseCsv 对空串返回 undefined 的筛选语义）。
 * 裸 flag（值为 true）报错，避免静默忽略。
 */
function parseListOverride(flags, name) {
  if (!Object.prototype.hasOwnProperty.call(flags, name)) return undefined;
  const raw = flags[name];
  if (raw === true) {
    throw createCliError(`--${name} 需要逗号分隔列表，清空请传空字符串`);
  }
  const text = raw == null ? '' : String(raw);
  if (text.trim() === '') return [];
  return parseCsv(text);
}

/**
 * gitAllowedDomains 后端是四态：undefined=不改、null=清空/未配置、[]=显式禁止注入、非空=白名单。
 * 因此显式空串映射为 null（不能复用 parseListOverride 的 []，否则会把「未配置」改成「禁止注入」）。
 */
function parseGitDomainsOverride(flags) {
  if (!Object.prototype.hasOwnProperty.call(flags, 'git-allowed-domains')) return undefined;
  const raw = flags['git-allowed-domains'];
  if (raw === true) {
    throw createCliError('--git-allowed-domains 需要逗号分隔域名，清空请传空字符串');
  }
  if (raw == null || String(raw).trim() === '') return null;
  return parseCsv(String(raw));
}

function parseVisibleRoleIds(flags) {
  if (!Object.prototype.hasOwnProperty.call(flags, 'visible-role-ids')) return undefined;
  const raw = flags['visible-role-ids'];
  if (raw === true) {
    throw createCliError('--visible-role-ids 需要角色 id 列表，清空请传空字符串');
  }
  const text = String(raw).trim();
  if (text === '') return [];
  const ids = [];
  for (const part of text.split(',')) {
    const token = part.trim();
    if (token === '') {
      throw createCliError('--visible-role-ids 含非法 id');
    }
    const id = Number(token);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw createCliError(`--visible-role-ids 含非法 id：${token}`);
    }
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length === 0) {
    throw createCliError('--visible-role-ids 含非法 id');
  }
  return ids;
}

async function handle(ctx) {
  const { subcommand, rest, flags, globals } = ctx;
  if (!subcommand || hasHelp(flags)) {
    process.stdout.write(HELP);
    return;
  }

  const common = {
    baseUrl: globals.baseUrl,
    token: globals.token,
    timeoutMs: globals.timeoutMs,
  };

  if (subcommand === 'experience') {
    const action = rest[0];
    if (!action || hasHelp(flags)) {
      process.stdout.write(HELP);
      return;
    }
    const agentId = requireNumber(flags, 'agent-id', 'Agent ID');
    switch (action) {
      case 'list': {
        const result = await request({
          ...common,
          method: 'GET',
          path: `/agents/${agentId}/experiences`,
        });
        outputResult(result, globals);
        return;
      }
      case 'create': {
        const content = requireString(flags, 'content', '经验内容');
        const body = {
          content,
          sortOrder: optionalNumber(flags, 'sort-order'),
          enabled: optionalBoolean(flags, 'enabled'),
        };
        const result = await request({
          ...common,
          method: 'POST',
          path: `/agents/${agentId}/experiences`,
          body,
        });
        outputResult(result, globals);
        return;
      }
      case 'update': {
        const id = requireNumber(flags, 'id', '经验 ID');
        const body = {};
        const content = optionalString(flags, 'content');
        const sortOrder = optionalNumber(flags, 'sort-order');
        const enabled = optionalBoolean(flags, 'enabled');
        if (content !== undefined) body.content = content;
        if (sortOrder !== undefined) body.sortOrder = sortOrder;
        if (enabled !== undefined) body.enabled = enabled;
        if (Object.keys(body).length === 0) {
          throw createCliError('请至少提供一个更新字段');
        }
        const result = await request({
          ...common,
          method: 'PUT',
          path: `/agents/${agentId}/experiences/${id}`,
          body,
        });
        outputResult(result, globals);
        return;
      }
      case 'delete': {
        const id = requireNumber(flags, 'id', '经验 ID');
        const result = await request({
          ...common,
          method: 'DELETE',
          path: `/agents/${agentId}/experiences/${id}`,
        });
        outputResult(result, globals);
        return;
      }
      default:
        throw createCliError(`未知 agent experience 子命令: ${action}\n${HELP}`);
    }
  }

  switch (subcommand) {
    case 'list': {
      const includeDisabled = optionalBoolean(flags, 'include-disabled');
      const missingGitDomains = optionalBoolean(flags, 'missing-git-domains');
      const result = await request({
        ...common,
        method: 'GET',
        path: '/agents',
        query: {
          keyword: optionalString(flags, 'keyword'),
          includeDisabled: includeDisabled ? true : undefined,
          missingGitDomains: missingGitDomains ? true : undefined,
        },
      });
      outputResult(result, globals);
      return;
    }
    case 'set-enabled': {
      const id = requireNumber(flags, 'id', 'Agent ID');
      const enabled = optionalBoolean(flags, 'enabled');
      if (enabled === undefined) {
        throw createCliError('缺少必填参数 --enabled（true 启用 / false 停用）');
      }
      const result = await request({
        ...common,
        method: 'PATCH',
        path: `/agents/${id}/enabled`,
        body: { enabled },
      });
      outputResult(result, globals);
      return;
    }
    case 'get': {
      const id = requireNumber(flags, 'id', 'Agent ID');
      const result = await request({ ...common, method: 'GET', path: `/agents/${id}` });
      outputResult(result, globals);
      return;
    }
    case 'create': {
      const body = buildAgentBody(flags, { requireCore: true });
      const result = await request({ ...common, method: 'POST', path: '/agents', body });
      outputResult(result, globals);
      return;
    }
    case 'update': {
      const id = requireNumber(flags, 'id', 'Agent ID');
      const body = buildAgentBody(flags);
      if (Object.keys(body).length === 0) {
        throw createCliError('请至少提供一个更新字段');
      }
      const result = await request({ ...common, method: 'PUT', path: `/agents/${id}`, body });
      outputResult(result, globals);
      return;
    }
    case 'delete': {
      const id = requireNumber(flags, 'id', 'Agent ID');
      const result = await request({ ...common, method: 'DELETE', path: `/agents/${id}` });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 agent 子命令: ${subcommand}\n${HELP}`);
  }
}

module.exports = { handle, HELP };
