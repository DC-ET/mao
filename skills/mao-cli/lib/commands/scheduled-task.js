'use strict';

const {
  createCliError,
  requireString,
  requireNumber,
  optionalString,
  optionalNumber,
  optionalBoolean,
  hasHelp,
} = require('../args');
const { request } = require('../http');
const { outputResult } = require('../output');

const HELP = `用法:
  mao scheduled-task list [--session-id <会话 id>]
  mao scheduled-task list-all [--page-num] [--page-size] [--keyword] [--user-id] [--agent-id] [--status ACTIVE|PAUSED] [--finished true|false]
  mao scheduled-task get --id <id>
  mao scheduled-task update --id <id> [--name] [--prompt] [--cron-expression] [--status ACTIVE|PAUSED] [--retry-max 0-5] [--retry-interval-minutes 1-60] [--missed-policy RUN_ONCE|SKIP] [--once true|false]
  mao scheduled-task runs --id <id> [--limit 1-50]
  mao scheduled-task run --id <id>
  mao scheduled-task delete --id <id>

说明:
  创建定时任务当前由 Agent 内置工具 create_scheduled_task 完成，用户 REST API 暂未暴露 create。
  list-all 需 scheduled-task:read 权限；筛选参数与管理后台一致。
  update/delete/run 他人任务需 scheduled-task:write 权限（本人任务不受限）；任务名称 ≤200 字符、提示词 ≤10000 字符。
  run 立即执行一次：不改下次触发计划、不完结一次性任务、不计连续失败；PAUSED/已完结任务也可试跑。
  任务正在执行中或绑定会话正忙时，run 会报错提示稍后再试。
`;

const STATUSES = new Set(['ACTIVE', 'PAUSED']);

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
      const sessionId = optionalNumber(flags, 'session-id');
      if (sessionId !== undefined && (!Number.isInteger(sessionId) || sessionId <= 0)) {
        throw createCliError(`参数 --session-id 必须为正整数，收到: ${sessionId}`);
      }
      const query = sessionId !== undefined ? { sessionId } : undefined;
      const result = await request({ ...common, method: 'GET', path: '/scheduled-tasks', query });
      outputResult(result, globals);
      return;
    }
    case 'list-all': {
      const status = optionalString(flags, 'status');
      if (status !== undefined) {
        const normalized = status.toUpperCase();
        if (!STATUSES.has(normalized)) {
          throw createCliError('--status 必须是 ACTIVE 或 PAUSED');
        }
      }
      const finishedRaw = optionalString(flags, 'finished');
      let finished;
      if (finishedRaw !== undefined) {
        const normalized = finishedRaw.toLowerCase();
        if (normalized !== 'true' && normalized !== 'false' && normalized !== '1' && normalized !== '0') {
          throw createCliError('--finished 必须是 true 或 false');
        }
        finished = normalized === '1' ? 'true' : normalized === '0' ? 'false' : normalized;
      }
      const result = await request({
        ...common,
        method: 'GET',
        path: '/scheduled-tasks/all',
        query: {
          pageNum: optionalNumber(flags, 'page-num'),
          pageSize: optionalNumber(flags, 'page-size'),
          keyword: optionalString(flags, 'keyword'),
          userId: optionalNumber(flags, 'user-id'),
          agentId: optionalNumber(flags, 'agent-id'),
          status: status === undefined ? undefined : status.toUpperCase(),
          finished,
        },
      });
      outputResult(result, globals);
      return;
    }
    case 'get': {
      const id = requireNumber(flags, 'id', '定时任务 ID');
      const result = await request({ ...common, method: 'GET', path: `/scheduled-tasks/${id}` });
      outputResult(result, globals);
      return;
    }
    case 'update': {
      const id = requireNumber(flags, 'id', '定时任务 ID');
      const body = {};
      const name = optionalString(flags, 'name');
      const prompt = optionalString(flags, 'prompt');
      const cronExpression = optionalString(flags, 'cron-expression');
      const status = optionalString(flags, 'status');
      if (name !== undefined) body.name = name;
      if (prompt !== undefined) body.prompt = prompt;
      if (cronExpression !== undefined) body.cronExpression = cronExpression;
      if (status !== undefined) {
        const normalized = status.toUpperCase();
        if (!STATUSES.has(normalized)) {
          throw createCliError('--status 必须是 ACTIVE 或 PAUSED');
        }
        body.status = normalized;
      }
      const retryMax = optionalNumber(flags, 'retry-max');
      const retryInterval = optionalNumber(flags, 'retry-interval-minutes');
      const missedPolicy = optionalString(flags, 'missed-policy');
      if (retryMax !== undefined) {
        if (!Number.isInteger(retryMax) || retryMax < 0 || retryMax > 5) {
          throw createCliError('--retry-max 必须是 0 到 5 的整数');
        }
        body.retryMax = retryMax;
      }
      if (retryInterval !== undefined) {
        if (!Number.isInteger(retryInterval) || retryInterval < 1 || retryInterval > 60) {
          throw createCliError('--retry-interval-minutes 必须是 1 到 60 的整数');
        }
        body.retryIntervalMinutes = retryInterval;
      }
      if (missedPolicy !== undefined) {
        const policy = missedPolicy.toUpperCase();
        if (policy !== 'RUN_ONCE' && policy !== 'SKIP') {
          throw createCliError('--missed-policy 必须是 RUN_ONCE 或 SKIP');
        }
        body.missedPolicy = policy;
      }
      const once = optionalBoolean(flags, 'once');
      if (once !== undefined) body.once = once;
      if (Object.keys(body).length === 0) {
        throw createCliError('请至少提供一个更新字段');
      }
      const result = await request({ ...common, method: 'PUT', path: `/scheduled-tasks/${id}`, body });
      outputResult(result, globals);
      return;
    }
    case 'runs': {
      const id = requireNumber(flags, 'id', '定时任务 ID');
      const limit = optionalNumber(flags, 'limit');
      const query = {};
      if (limit !== undefined) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
          throw createCliError('--limit 必须是 1 到 50 的整数');
        }
        query.limit = String(limit);
      }
      const result = await request({ ...common, method: 'GET', path: `/scheduled-tasks/${id}/runs`, query });
      outputResult(result, globals);
      return;
    }
    case 'run': {
      const id = requireNumber(flags, 'id', '定时任务 ID');
      const result = await request({ ...common, method: 'POST', path: `/scheduled-tasks/${id}/run` });
      outputResult(result, globals);
      return;
    }
    case 'delete': {
      const id = requireNumber(flags, 'id', '定时任务 ID');
      const result = await request({ ...common, method: 'DELETE', path: `/scheduled-tasks/${id}` });
      outputResult(result, globals);
      return;
    }
    case 'create':
      throw createCliError('scheduled-task create 暂不支持：当前创建入口是 Agent 工具 create_scheduled_task');
    default:
      throw createCliError(`未知 scheduled-task 子命令: ${subcommand}\n${HELP}`);
  }
}

module.exports = { handle, HELP };
