'use strict';

const {
  createCliError,
  requireString,
  requireNumber,
  optionalString,
  optionalNumber,
  optionalSessionId,
  optionalBoolean,
  hasHelp,
} = require('../args');
const { request } = require('../http');
const { outputResult } = require('../output');

const HELP = `用法:
  mao open token list
  mao open token create --name <名称> [--scope open:run]        # scope 逗号分隔，首期仅 open:run
  mao open token reveal --id <id>                               # 再次打印明文 Token（加密留存，随时可取）
  mao open token delete --id <id>                                # 吊销：立即失效，记录保留
  mao open token purge --id <id>                                 # 永久删除：行移除，调用流水保留
  mao open token log-full-body --id <id> --enabled true|false
  mao open token re-enable --id <id>
  mao open calls list [--token-id <id>] [--trigger-id <id>] [--agent-id <id>] [--outcome <值>] [--source <值>] [--http-status <n>] [--start-date YYYY-MM-DD] [--end-date YYYY-MM-DD] [--page <n>] [--size <n>]
  mao open calls get --id <id>
  mao open trigger list
  mao open trigger create --name <名称> --agent-id <id> [--session-id <id|current>]   # secret 只显示一次
  mao open trigger update --id <id> [--name] [--agent-id] [--session-id <id|current>] [--enabled true|false]
  mao open trigger delete --id <id>
  mao open trigger rotate-secret --id <id>                       # 新明文只显示一次
  mao open subscription list
  mao open subscription create --event <task.completed|task.failed|question.pending|digest.daily> --target-url <https-url>  # secret 只显示一次
  mao open subscription set-enabled --id <id> --enabled true|false
  mao open subscription deliveries --id <订阅id>
  mao open subscription test --id <订阅id>                       # 同步发一条 test 示例事件，不写投递历史
  mao open subscription delete --id <id>
  mao open admin calls [--user-id] [--token-id] [--trigger-id] [--agent-id] [--outcome] [--source] [--http-status] [--start-date] [--end-date] [--page] [--size]   # 管理端全量流水（openapi:read）
  mao open admin call --id <id>                                  # 管理端流水详情（openapi:read）
  mao open admin stats [--granularity day|token] [--start-date] [--end-date] [--token-id] [--agent-id]   # 调用统计（openapi:read）
  mao open admin replay --id <id> [--message <文本>]              # 重发一次 API 调用（openapi:replay）
  mao open run --agent-id <id> --message <文本> [--session-id <id|current>] --api-token <mao_...>

说明:
  管理子命令（token/trigger/subscription）走登录会话 JWT，只能管理本人资源；
  API Token 仅在 /v1/open/** 生效，不能调用其它 REST 接口。
  API Token 明文加密留存，token reveal --id 可随时再次打印；触发器/订阅 secret 仍只在 create 与 rotate-secret 时出现一次，请当场保存。
  run 需 --api-token 传 mao_ 前缀 API Token；会话忙时自动排队（响应 queued=true，202 异步语义）。
  calls 查看本人 Token/触发器的入站调用流水。完整记录默认关闭，开启后请求体会进流水并留审计。
  连续失败达到阈值的 Token 会自动停用，恢复用 token re-enable。管理端全量流水 / 统计 / 重放用 admin 子命令（需 openapi:read / openapi:replay）。
`;

const EVENTS = new Set(['task.completed', 'task.failed', 'question.pending', 'digest.daily']);
const SCOPES = new Set(['open:run']);

function parseCsvList(raw) {
  return String(raw)
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v !== '');
}

async function tokenGroup(ctx) {
  const { action, flags, globals, common } = ctx;
  switch (action) {
    case 'list': {
      outputResult(await request({ ...common, method: 'GET', path: '/open/tokens' }), globals);
      return;
    }
    case 'create': {
      const name = requireString(flags, 'name', '令牌名称');
      const rawScopes = optionalString(flags, 'scope') ?? 'open:run';
      const scopes = parseCsvList(rawScopes);
      for (const scope of scopes) {
        if (!SCOPES.has(scope)) {
          throw createCliError(`--scope 仅支持 ${[...SCOPES].join(' / ')}`);
        }
      }
      if (scopes.length === 0) {
        throw createCliError('--scope 不能为空');
      }
      const result = await request({
        ...common,
        method: 'POST',
        path: '/open/tokens',
        body: { name, scopes },
      });
      outputResult(result, globals);
      return;
    }
    case 'delete': {
      const id = requireNumber(flags, 'id', '令牌 ID');
      outputResult(await request({ ...common, method: 'DELETE', path: `/open/tokens/${id}` }), globals);
      return;
    }
    case 'purge': {
      const id = requireNumber(flags, 'id', '令牌 ID');
      outputResult(await request({ ...common, method: 'DELETE', path: `/open/tokens/${id}/permanent` }), globals);
      return;
    }
    case 'reveal': {
      const id = requireNumber(flags, 'id', '令牌 ID');
      outputResult(await request({ ...common, method: 'GET', path: `/open/tokens/${id}/plain` }), globals);
      return;
    }
    case 'log-full-body': {
      const id = requireNumber(flags, 'id', '令牌 ID');
      const enabled = optionalBoolean(flags, 'enabled');
      if (enabled == null) throw createCliError('--enabled 必须为 true 或 false');
      outputResult(await request({ ...common, method: 'PUT', path: `/open/tokens/${id}/log-full-body`, body: { enabled } }), globals);
      return;
    }
    case 're-enable': {
      const id = requireNumber(flags, 'id', '令牌 ID');
      outputResult(await request({ ...common, method: 'POST', path: `/open/tokens/${id}/re-enable` }), globals);
      return;
    }
    default:
      process.stdout.write(HELP);
  }
}

async function triggerGroup(ctx) {
  const { action, flags, globals, common } = ctx;
  switch (action) {
    case 'list': {
      outputResult(await request({ ...common, method: 'GET', path: '/open/triggers' }), globals);
      return;
    }
    case 'create': {
      const name = requireString(flags, 'name', '触发器名称');
      const agentId = requireNumber(flags, 'agent-id', 'Agent ID');
      const result = await request({
        ...common,
        method: 'POST',
        path: '/open/triggers',
        body: { name, agentId, sessionId: optionalSessionId(flags) },
      });
      outputResult(result, globals);
      return;
    }
    case 'update': {
      const id = requireNumber(flags, 'id', '触发器 ID');
      const body = {};
      const name = optionalString(flags, 'name');
      const agentId = optionalNumber(flags, 'agent-id');
      const sessionId = optionalSessionId(flags);
      const enabled = optionalBoolean(flags, 'enabled');
      if (name != null) body.name = name;
      if (agentId != null) body.agentId = agentId;
      if (sessionId != null) body.sessionId = sessionId;
      if (enabled != null) body.enabled = enabled;
      outputResult(await request({ ...common, method: 'PUT', path: `/open/triggers/${id}`, body }), globals);
      return;
    }
    case 'delete': {
      const id = requireNumber(flags, 'id', '触发器 ID');
      outputResult(await request({ ...common, method: 'DELETE', path: `/open/triggers/${id}` }), globals);
      return;
    }
    case 'rotate-secret': {
      const id = requireNumber(flags, 'id', '触发器 ID');
      const result = await request({
        ...common,
        method: 'POST',
        path: `/open/triggers/${id}/rotate-secret`,
      });
      outputResult(result, globals);
      return;
    }
    default:
      process.stdout.write(HELP);
  }
}

async function subscriptionGroup(ctx) {
  const { action, flags, globals, common } = ctx;
  switch (action) {
    case 'list': {
      outputResult(await request({ ...common, method: 'GET', path: '/open/subscriptions' }), globals);
      return;
    }
    case 'create': {
      const event = requireString(flags, 'event', '事件类型');
      if (!EVENTS.has(event)) {
        throw createCliError(`--event 仅支持 ${[...EVENTS].join(' / ')}`);
      }
      const targetUrl = requireString(flags, 'target-url', '目标 URL');
      const result = await request({
        ...common,
        method: 'POST',
        path: '/open/subscriptions',
        body: { event, targetUrl },
      });
      outputResult(result, globals);
      return;
    }
    case 'set-enabled': {
      const id = requireNumber(flags, 'id', '订阅 ID');
      const enabled = optionalBoolean(flags, 'enabled');
      if (enabled == null) {
        throw createCliError('--enabled 必填（true|false）');
      }
      outputResult(await request({
        ...common,
        method: 'PUT',
        path: `/open/subscriptions/${id}`,
        body: { enabled },
      }), globals);
      return;
    }
    case 'deliveries': {
      const id = requireNumber(flags, 'id', '订阅 ID');
      outputResult(await request({ ...common, method: 'GET', path: `/open/subscriptions/${id}/deliveries` }), globals);
      return;
    }
    case 'test': {
      const id = requireNumber(flags, 'id', '订阅 ID');
      outputResult(await request({ ...common, method: 'POST', path: `/open/subscriptions/${id}/test` }), globals);
      return;
    }
    case 'delete': {
      const id = requireNumber(flags, 'id', '订阅 ID');
      outputResult(await request({ ...common, method: 'DELETE', path: `/open/subscriptions/${id}` }), globals);
      return;
    }
    default:
      process.stdout.write(HELP);
  }
}

async function callsGroup(ctx) {
  const { action, flags, globals, common } = ctx;
  switch (action) {
    case 'list': {
      const query = new URLSearchParams();
      const tokenId = optionalNumber(flags, 'token-id');
      const triggerId = optionalNumber(flags, 'trigger-id');
      const agentId = optionalNumber(flags, 'agent-id');
      const httpStatus = optionalNumber(flags, 'http-status');
      const outcome = optionalString(flags, 'outcome');
      const source = optionalString(flags, 'source');
      const startDate = optionalString(flags, 'start-date');
      const endDate = optionalString(flags, 'end-date');
      const page = optionalNumber(flags, 'page');
      const size = optionalNumber(flags, 'size');
      if (tokenId != null) query.set('tokenId', String(tokenId));
      if (triggerId != null) query.set('triggerId', String(triggerId));
      if (agentId != null) query.set('agentId', String(agentId));
      if (httpStatus != null) query.set('httpStatus', String(httpStatus));
      if (outcome != null) query.set('outcome', outcome);
      if (source != null) query.set('source', source);
      if (startDate != null) query.set('startDate', startDate);
      if (endDate != null) query.set('endDate', endDate);
      if (page != null) query.set('page', String(page));
      if (size != null) query.set('size', String(size));
      const qs = query.toString();
      outputResult(await request({ ...common, method: 'GET', path: `/open/calls${qs ? `?${qs}` : ''}` }), globals);
      return;
    }
    case 'get': {
      const id = requireNumber(flags, 'id', '流水 ID');
      outputResult(await request({ ...common, method: 'GET', path: `/open/calls/${id}` }), globals);
      return;
    }
    default:
      process.stdout.write(HELP);
  }
}

/** 管理端全量流水 / 统计 / 重放：需 openapi:read（重放另需 openapi:replay）。 */
async function adminGroup(ctx) {
  const { action, flags, globals, common } = ctx;
  switch (action) {
    case 'calls': {
      const query = new URLSearchParams();
      const numbers = [
        ['user-id', 'userId'], ['token-id', 'tokenId'], ['trigger-id', 'triggerId'],
        ['agent-id', 'agentId'], ['http-status', 'httpStatus'], ['page', 'page'], ['size', 'size'],
      ];
      const strings = [
        ['outcome', 'outcome'], ['source', 'source'],
        ['start-date', 'startDate'], ['end-date', 'endDate'],
      ];
      for (const [flag, param] of numbers) {
        const value = optionalNumber(flags, flag);
        if (value != null) query.set(param, String(value));
      }
      for (const [flag, param] of strings) {
        const value = optionalString(flags, flag);
        if (value != null) query.set(param, value);
      }
      const qs = query.toString();
      outputResult(await request({ ...common, method: 'GET', path: `/admin/openapi/calls${qs ? `?${qs}` : ''}` }), globals);
      return;
    }
    case 'call': {
      const id = requireNumber(flags, 'id', '流水 ID');
      outputResult(await request({ ...common, method: 'GET', path: `/admin/openapi/calls/${id}` }), globals);
      return;
    }
    case 'stats': {
      const query = new URLSearchParams();
      const granularity = optionalString(flags, 'granularity');
      if (granularity != null) {
        if (granularity !== 'day' && granularity !== 'token') {
          throw createCliError('--granularity 只能是 day 或 token');
        }
        query.set('granularity', granularity);
      }
      for (const [flag, param] of [['start-date', 'startDate'], ['end-date', 'endDate']]) {
        const value = optionalString(flags, flag);
        if (value != null) query.set(param, value);
      }
      for (const [flag, param] of [['token-id', 'tokenId'], ['agent-id', 'agentId']]) {
        const value = optionalNumber(flags, flag);
        if (value != null) query.set(param, String(value));
      }
      const qs = query.toString();
      outputResult(await request({ ...common, method: 'GET', path: `/admin/openapi/call-stats${qs ? `?${qs}` : ''}` }), globals);
      return;
    }
    case 'replay': {
      const id = requireNumber(flags, 'id', '流水 ID');
      const message = optionalString(flags, 'message');
      outputResult(await request({
        ...common,
        method: 'POST',
        path: `/admin/openapi/calls/${id}/replay`,
        body: message === undefined ? {} : { message },
      }), globals);
      return;
    }
    default:
      process.stdout.write(HELP);
  }
}

/** run：唯一以 API Token（mao_）调用的子命令，Bearer 头直传，不进 JWT 缓存。 */
async function runAction({ flags, globals }) {
  const apiToken = requireString(flags, 'api-token', 'API Token（mao_ 前缀）');
  if (!apiToken.startsWith('mao_')) {
    throw createCliError('--api-token 必须是 mao_ 前缀的 API Token');
  }
  const agentId = requireNumber(flags, 'agent-id', 'Agent ID');
  const message = requireString(flags, 'message', '触发消息');
  const result = await request({
    baseUrl: globals.baseUrl,
    token: apiToken,
    timeoutMs: globals.timeoutMs,
    method: 'POST',
    path: `/open/agents/${agentId}/run`,
    body: { message, sessionId: optionalSessionId(flags) },
  });
  outputResult(result, globals);
}

async function handle(ctx) {
  const { subcommand, flags, globals, rest } = ctx;
  if (!subcommand || hasHelp(flags)) {
    process.stdout.write(HELP);
    return;
  }

  const common = {
    baseUrl: globals.baseUrl,
    token: globals.token,
    timeoutMs: globals.timeoutMs,
  };

  if (subcommand === 'run') {
    await runAction({ flags, globals });
    return;
  }

  const action = rest[0];
  if (!action) {
    process.stdout.write(HELP);
    return;
  }
  const groupCtx = { action, flags, globals, common };
  switch (subcommand) {
    case 'token':
      await tokenGroup(groupCtx);
      return;
    case 'trigger':
      await triggerGroup(groupCtx);
      return;
    case 'subscription':
      await subscriptionGroup(groupCtx);
      return;
    case 'calls':
      await callsGroup(groupCtx);
      return;
    case 'admin':
      await adminGroup(groupCtx);
      return;
    default:
      process.stdout.write(HELP);
  }
}

module.exports = { handle };
