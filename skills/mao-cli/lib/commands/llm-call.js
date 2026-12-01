'use strict';

const {
  getString,
  getNumber,
  optionalSessionId,
  getBool,
  pickDefined,
  hasFlag,
} = require('../args');
const { get } = require('../http');
const { emitResult, printError } = require('../output');

function help() {
  return `llm-call — LLM 调用流水

命令:
  mao llm-call me [--page] [--size] [--scene] [--success] [--cancelled] [--session-id <id|current>] [--model-id] [--start-date] [--end-date]
  mao llm-call me-summary [--range 1d|3d|7d|30d|90d|all] [--start-date] [--end-date]
  mao llm-call me-trends [--range] [--granularity day|hour] [--start-date] [--end-date]
  mao llm-call list [--page] [--size] [--user-id] [--session-id <id|current>] [--agent-id] [--model-id] [--scene] [--success] [--cancelled] [--range] [--start-date] [--end-date]
  mao llm-call user-summary --user-id ID [--range] [--start-date] [--end-date]          # 管理端单用户用量（analytics:read）
  mao llm-call user-trends --user-id ID [--range] [--granularity day|hour] [--start-date] [--end-date]

结果三态: --success true=成功; --success false=纯失败(不含取消); --cancelled true=用户取消(点停止), 与成败互斥另列一档
list 的时间窗默认最近 7 天（含今天）。--range 1d|3d|7d|30d|90d|all；all = 全部时间。
--start-date / --end-date 为显式区间（优先于预设档；--range all 会忽略日期）。me 不带日期时不限时间。
`;
}

async function run(ctx, subcommand, _rest, flags) {
  if (!subcommand || hasFlag(flags, 'help')) {
    process.stdout.write(help() + '\n');
    return;
  }

  const success = getBool(flags, 'success');
  const cancelled = getBool(flags, 'cancelled');
  const common = pickDefined({
    page: getNumber(flags, 'page'),
    size: getNumber(flags, 'size'),
    sessionId: optionalSessionId(flags),
    modelId: getNumber(flags, 'model-id'),
    scene: getString(flags, 'scene'),
    success: success === undefined ? undefined : success,
    cancelled: cancelled === undefined ? undefined : cancelled,
    startDate: getString(flags, 'start-date'),
    endDate: getString(flags, 'end-date'),
  });

  switch (subcommand) {
    case 'me': {
      const result = await get(ctx, '/llm-calls/me', common);
      emitResult(result, { raw: ctx.raw });
      return;
    }
    case 'list': {
      const result = await get(ctx, '/admin/llm-calls', pickDefined({
        ...common,
        userId: getNumber(flags, 'user-id'),
        agentId: getNumber(flags, 'agent-id'),
        // 缺省由后端按最近 7 天兜底；all = 全部时间
        range: getString(flags, 'range'),
      }));
      emitResult(result, { raw: ctx.raw });
      return;
    }
    case 'me-summary':
    case 'me-trends': {
      const path = subcommand === 'me-summary' ? '/llm-calls/me/summary' : '/llm-calls/me/trends';
      const result = await get(ctx, path, pickDefined({
        range: getString(flags, 'range'),
        startDate: getString(flags, 'start-date'),
        endDate: getString(flags, 'end-date'),
        granularity: getString(flags, 'granularity'),
      }));
      emitResult(result, { raw: ctx.raw });
      return;
    }
    case 'user-summary':
    case 'user-trends': {
      const userId = getNumber(flags, 'user-id');
      if (userId === undefined) {
        printError('缺少必填参数 --user-id');
        process.exit(1);
      }
      const path = subcommand === 'user-summary'
        ? `/admin/users/${userId}/usage/summary`
        : `/admin/users/${userId}/usage/trends`;
      const result = await get(ctx, path, pickDefined({
        range: getString(flags, 'range'),
        startDate: getString(flags, 'start-date'),
        endDate: getString(flags, 'end-date'),
        granularity: getString(flags, 'granularity'),
      }));
      emitResult(result, { raw: ctx.raw });
      return;
    }
    default:
      printError(`未知 llm-call 命令: ${subcommand}`);
  }
}

module.exports = { help, run };
