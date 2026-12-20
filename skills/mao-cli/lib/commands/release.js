'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createCliError, hasHelp } = require('../args');
const { request, uploadMultipart } = require('../http');
const { outputResult } = require('../output');

/** 安装包单文件可达 160MB+，默认超时从 30s 提高到 30 分钟；--timeout-ms 仍可覆盖。 */
const RELEASE_TIMEOUT_MS = 30 * 60 * 1000;

const HELP = `用法:
  mao release list [--json]
  mao release upload <文件> [文件...] [--timeout-ms <n>] [--json]
  mao release remove <文件名> --yes [--json]

说明:
  upload 逐文件流式暂存到服务端，全部成功后一次性校验清单 sha512 并发布；
  更新清单引用的安装包必须在同一批文件中。需要 release:write 权限。
  remove 为防误删必须显式传 --yes。
`;

async function handle(ctx) {
  const { subcommand, rest, flags, globals } = ctx;
  if (!subcommand || hasHelp(flags)) {
    process.stdout.write(HELP);
    return;
  }

  const common = {
    baseUrl: globals.baseUrl,
    token: globals.token,
    timeoutMs: globals.timeoutMs || RELEASE_TIMEOUT_MS,
  };
  const log = (message) => {
    if (!globals.json) process.stdout.write(`${message}\n`);
  };

  switch (subcommand) {
    case 'list': {
      const result = await request({ ...common, method: 'GET', path: '/admin/releases' });
      outputResult(result, globals);
      return;
    }
    case 'upload': {
      if (!rest || rest.length === 0) throw createCliError('请提供至少一个本地文件路径');
      const files = rest.map((raw) => {
        const filePath = path.resolve(String(raw));
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
          throw createCliError(`文件不存在: ${filePath}`);
        }
        return { fieldName: 'files', filePath, filename: path.basename(filePath) };
      });

      let token = null;
      for (const file of files) {
        log(`上传 ${file.filename} ...`);
        const staged = await uploadMultipart({
          ...common,
          method: 'POST',
          path: '/admin/releases/stage',
          query: token ? { token } : undefined,
          fields: {},
          files: [file],
        });
        token = staged && staged.data && staged.data.token;
        if (!token) throw createCliError('服务端未返回暂存令牌，请检查服务端日志');
      }

      log('校验清单并发布...');
      let committed;
      try {
        committed = await request({
          ...common,
          method: 'POST',
          path: '/admin/releases/commit',
          body: { token },
        });
      } catch (commitError) {
        if (token) {
          try {
            await request({
              ...common,
              method: 'DELETE',
              path: `/admin/releases/stage/${encodeURIComponent(token)}`,
            });
          } catch {
            // 取消暂存失败不能掩盖原始发布错误；服务端 TTL 仍会清理暂存目录。
          }
        }
        throw commitError;
      }
      outputResult(committed, globals);
      return;
    }
    case 'remove': {
      const name = (rest && rest[0]) || flags.name;
      if (typeof name !== 'string' || name.length === 0) throw createCliError('请提供要删除的文件名');
      if (flags.yes !== true && flags.y !== true) {
        throw createCliError('删除发布文件需要显式 --yes 确认');
      }
      const result = await request({
        ...common,
        method: 'DELETE',
        path: `/admin/releases/${encodeURIComponent(name)}`,
      });
      outputResult(result, globals);
      return;
    }
    default:
      process.stdout.write(HELP);
  }
}

module.exports = { handle, HELP, RELEASE_TIMEOUT_MS };
