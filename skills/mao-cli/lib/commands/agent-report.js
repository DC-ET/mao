'use strict';

const {
  createCliError,
  requireNumber,
  optionalString,
  optionalNumber,
  hasHelp,
} = require('../args');
const { request } = require('../http');
const { outputResult } = require('../output');

const HELP = `用法:
  mao agent-report summary
  mao agent-report list [--status OPEN|ACKNOWLEDGED|RESOLVED|DISMISSED] [--category system_vulnerability|self_bug|tool_defect|skill_defect|malicious_instruction|other] [--severity low|medium|high|critical] [--start-date YYYY-MM-DD] [--end-date YYYY-MM-DD] [--page N] [--page-size N]
  mao agent-report get --id <id>
  mao agent-report status --id <id> --status ACKNOWLEDGED|RESOLVED|DISMISSED [--note <备注>]

说明:
  Agent 静默问题上报（report_issue 工具服务端直写，没有用户侧写接口）；本模块为管理端只读列表/详情 + 状态处置。
  summary / list / get 需 agent-report:read；status 需 agent-report:write。
  状态流转：OPEN → ACKNOWLEDGED / RESOLVED / DISMISSED，合法性由后端状态机校验。
`;

const STATUSES = new Set(['OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'DISMISSED']);
const CATEGORIES = new Set([
  'system_vulnerability', 'self_bug', 'tool_defect', 'skill_defect', 'malicious_instruction', 'other',
]);
const SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);

function optionalChoice(flags, name, allowed) {
  const value = optionalString(flags, name);
  if (value === undefined) return undefined;
  if (!allowed.has(value)) {
    throw createCliError(`参数 --${name} 只能是 ${[...allowed].join(' / ')}，收到: ${value}`);
  }
  return value;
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
    case 'summary': {
      const result = await request({ ...common, method: 'GET', path: '/agent-report/admin/summary' });
      outputResult(result, globals);
      return;
    }
    case 'list': {
      const result = await request({
        ...common,
        method: 'GET',
        path: '/agent-report/admin/list',
        query: {
          status: optionalChoice(flags, 'status', STATUSES),
          category: optionalChoice(flags, 'category', CATEGORIES),
          severity: optionalChoice(flags, 'severity', SEVERITIES),
          startDate: optionalString(flags, 'start-date'),
          endDate: optionalString(flags, 'end-date'),
          page: optionalNumber(flags, 'page'),
          pageSize: optionalNumber(flags, 'page-size'),
        },
      });
      outputResult(result, globals);
      return;
    }
    case 'get': {
      const id = requireNumber(flags, 'id', '上报 ID');
      const result = await request({ ...common, method: 'GET', path: `/agent-report/admin/${id}` });
      outputResult(result, globals);
      return;
    }
    case 'status': {
      const id = requireNumber(flags, 'id', '上报 ID');
      const status = optionalChoice(flags, 'status', STATUSES);
      if (status === undefined) {
        throw createCliError('缺少必填参数 --status（ACKNOWLEDGED / RESOLVED / DISMISSED）');
      }
      const note = optionalString(flags, 'note');
      const body = { status };
      if (note !== undefined) body.note = note;
      const result = await request({
        ...common,
        method: 'PUT',
        path: `/agent-report/admin/${id}/status`,
        body,
      });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 agent-report 子命令: ${subcommand}\n${HELP}`);
  }
}

module.exports = { handle, HELP };