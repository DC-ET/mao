'use strict';

const {
  createCliError,
  requireNumber,
  requireString,
  optionalString,
  optionalNumber,
  optionalSessionId,
  optionalBoolean,
  hasHelp,
} = require('../args');
const { request } = require('../http');
const { outputResult } = require('../output');

const HELP = `用法:
  mao approval-rule list [--scope USER|SESSION] [--rule-type SHELL_PREFIX|SHELL_EXACT|MCP_TOOL] [--include-session] [--session-id <id|current>] [--page N] [--page-size N]
  mao approval-rule create --rule-type SHELL_PREFIX|SHELL_EXACT|MCP_TOOL --rule-value <值>
  mao approval-rule update --id <id> [--enabled true|false] [--rule-value <值>]
  mao approval-rule delete --id <id>
  mao approval-rule promote --id <id>                     # 会话级规则提升为用户级（复制语义，同值幂等）
  mao approval-rule admin-list [--user-id <id>] [--type SHELL_PREFIX|SHELL_EXACT|MCP_TOOL] [--enabled true|false] [--page N] [--size N]   # 管理端全量只读（approval-rule:read）

说明:
  工具审批「总是允许」规则的本人增删改查；scope 缺省 USER，includeSession+session-id 附带该会话的 SESSION 规则。
  服务端会做归一化（前缀按词边界）与 denylist 拒绝；--rule-value 上限 512 字符。
`;

const RULE_TYPES = new Set(['SHELL_PREFIX', 'SHELL_EXACT', 'MCP_TOOL']);
const SCOPES = new Set(['USER', 'SESSION']);

function optionalChoice(flags, name, allowed) {
  const value = optionalString(flags, name);
  if (value === undefined) return undefined;
  const normalized = value.toUpperCase();
  if (!allowed.has(normalized)) {
    throw createCliError(`参数 --${name} 只能是 ${[...allowed].join(' / ')}，收到: ${value}`);
  }
  return normalized;
}

async function handle(ctx) {
  const { subcommand, flags, globals } = ctx;
  if (!subcommand || hasHelp(flags)) {
    process.stdout.write(HELP);
    return;
  }

  const common = {
    baseUrl: globals.baseUrl,
    token: globals.token,
    timeoutMs: globals.timeoutMs,
  };

  switch (subcommand) {
    case 'list': {
      const includeSession = optionalBoolean(flags, 'include-session');
      const result = await request({
        ...common,
        method: 'GET',
        path: '/approval-rules',
        query: {
          scope: optionalChoice(flags, 'scope', SCOPES),
          ruleType: optionalChoice(flags, 'rule-type', RULE_TYPES),
          includeSession: includeSession === true ? 1 : undefined,
          sessionId: optionalSessionId(flags),
          page: optionalNumber(flags, 'page'),
          pageSize: optionalNumber(flags, 'page-size'),
        },
      });
      outputResult(result, globals);
      return;
    }
    case 'create': {
      const ruleType = optionalChoice(flags, 'rule-type', RULE_TYPES);
      if (ruleType === undefined) {
        throw createCliError('缺少必填参数 --rule-type（SHELL_PREFIX / SHELL_EXACT / MCP_TOOL）');
      }
      const ruleValue = requireString(flags, 'rule-value', '规则值');
      const result = await request({
        ...common,
        method: 'POST',
        path: '/approval-rules',
        body: { ruleType, ruleValue },
      });
      outputResult(result, globals);
      return;
    }
    case 'update': {
      const id = requireNumber(flags, 'id', '规则 ID');
      const enabled = optionalBoolean(flags, 'enabled');
      const ruleValue = optionalString(flags, 'rule-value');
      const body = {};
      if (enabled !== undefined) body.enabled = enabled;
      if (ruleValue !== undefined) body.ruleValue = ruleValue;
      if (Object.keys(body).length === 0) {
        throw createCliError('请至少提供 --enabled 或 --rule-value');
      }
      const result = await request({
        ...common,
        method: 'PATCH',
        path: `/approval-rules/${id}`,
        body,
      });
      outputResult(result, globals);
      return;
    }
    case 'delete': {
      const id = requireNumber(flags, 'id', '规则 ID');
      const result = await request({ ...common, method: 'DELETE', path: `/approval-rules/${id}` });
      outputResult(result, globals);
      return;
    }
    case 'promote': {
      const id = requireNumber(flags, 'id', '会话级规则 ID');
      const result = await request({ ...common, method: 'POST', path: `/approval-rules/${id}/promote` });
      outputResult(result, globals);
      return;
    }
    case 'admin-list': {
      const enabled = optionalBoolean(flags, 'enabled');
      const result = await request({
        ...common,
        method: 'GET',
        path: '/admin/approval-rules',
        query: {
          userId: optionalNumber(flags, 'user-id'),
          type: optionalChoice(flags, 'type', RULE_TYPES),
          enabled: enabled === undefined ? undefined : String(enabled),
          page: optionalNumber(flags, 'page'),
          size: optionalNumber(flags, 'size'),
        },
      });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 approval-rule 子命令: ${subcommand}\n${HELP}`);
  }
}

module.exports = { handle, HELP };