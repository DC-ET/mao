'use strict';

const {
  createCliError,
  optionalString,
  optionalBoolean,
  hasHelp,
} = require('../args');
const { request } = require('../http');
const { outputResult } = require('../output');

const HELP = `用法:
  mao digest get
  mao digest set [--enabled true|false] [--push-time HH:MM] [--outbound-enabled true|false]
  mao digest send-now

说明:
  每日运营摘要（邮件）的本人偏好；仅需登录，不加管理权限码。
  push-time 为 HH:MM（服务器本地时区）；outbound-enabled 控制是否同时投递出站订阅 digest.daily。
  send-now 走与调度器同一条生成与投递链路试发一次，不写 last_digest_date（可重复调用）。
`;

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
    case 'get': {
      const result = await request({ ...common, method: 'GET', path: '/digest/preferences' });
      outputResult(result, globals);
      return;
    }
    case 'set': {
      const enabled = optionalBoolean(flags, 'enabled');
      const pushTime = optionalString(flags, 'push-time');
      const outboundEnabled = optionalBoolean(flags, 'outbound-enabled');
      const body = {};
      if (enabled !== undefined) body.enabled = enabled;
      if (pushTime !== undefined) {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(pushTime)) {
          throw createCliError('--push-time 必须是 HH:MM（00:00~23:59）');
        }
        body.pushTime = pushTime;
      }
      if (outboundEnabled !== undefined) body.outboundEnabled = outboundEnabled;
      if (Object.keys(body).length === 0) {
        throw createCliError('请至少提供 --enabled / --push-time / --outbound-enabled');
      }
      const result = await request({
        ...common,
        method: 'PATCH',
        path: '/digest/preferences',
        body,
      });
      outputResult(result, globals);
      return;
    }
    case 'send-now': {
      const result = await request({ ...common, method: 'POST', path: '/digest/send-now' });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 digest 子命令: ${subcommand}\n${HELP}`);
  }
}

module.exports = { handle, HELP };