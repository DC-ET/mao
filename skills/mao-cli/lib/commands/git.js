'use strict';

const {
  createCliError,
  requireString,
  requireNumber,
  optionalString,
  hasHelp,
} = require('../args');
const { request } = require('../http');
const { outputResult } = require('../output');

const HELP = `用法:
  mao git list
  mao git create --domain <域名> --access-token <token> [--description]
  mao git update --id <id> [--access-token] [--description]
  mao git delete --id <id>
  mao git my-defaults                                  # 我可用的系统默认凭证（域名+备注，脱敏）
  mao git admin-user-list --user-id <id>                # 管理端查看指定用户凭证（user:read）
  mao git admin-user-delete --user-id <id> --id <凭证id> # 管理端删除用户凭证（user:write）
  mao git domains                                       # 全站 Git 域名并集（agent:read）
  mao git default-list                                  # 系统默认凭证（settings:read）
  mao git default-create --domain <域名> --access-token <token> [--description]   # settings:write
  mao git default-update --id <id> [--access-token] [--description]
  mao git default-delete --id <id>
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
    case 'list': {
      const result = await request({ ...common, method: 'GET', path: '/user/git-credentials' });
      outputResult(result, globals);
      return;
    }
    case 'create': {
      const domain = requireString(flags, 'domain', 'Git 域名');
      const accessToken = requireString(flags, 'access-token', 'Access Token');
      const description = optionalString(flags, 'description');
      const result = await request({
        ...common,
        method: 'POST',
        path: '/user/git-credentials',
        body: { domain, accessToken, description },
      });
      outputResult(result, globals);
      return;
    }
    case 'update': {
      const id = requireNumber(flags, 'id', '凭证 ID');
      const body = {};
      const accessToken = optionalString(flags, 'access-token');
      const description = optionalString(flags, 'description');
      if (accessToken !== undefined) body.accessToken = accessToken;
      if (description !== undefined) body.description = description;
      if (Object.keys(body).length === 0) {
        throw createCliError('请至少提供 --access-token 或 --description');
      }
      const result = await request({
        ...common,
        method: 'PUT',
        path: `/user/git-credentials/${id}`,
        body,
      });
      outputResult(result, globals);
      return;
    }
    case 'delete': {
      const id = requireNumber(flags, 'id', '凭证 ID');
      const result = await request({
        ...common,
        method: 'DELETE',
        path: `/user/git-credentials/${id}`,
      });
      outputResult(result, globals);
      return;
    }
    case 'my-defaults': {
      const result = await request({ ...common, method: 'GET', path: '/user/git-default-credentials' });
      outputResult(result, globals);
      return;
    }
    case 'admin-user-list': {
      const userId = requireNumber(flags, 'user-id', '用户 ID');
      const result = await request({ ...common, method: 'GET', path: `/admin/users/${userId}/git-credentials` });
      outputResult(result, globals);
      return;
    }
    case 'admin-user-delete': {
      const userId = requireNumber(flags, 'user-id', '用户 ID');
      const id = requireNumber(flags, 'id', '凭证 ID');
      const result = await request({
        ...common,
        method: 'DELETE',
        path: `/admin/users/${userId}/git-credentials/${id}`,
      });
      outputResult(result, globals);
      return;
    }
    case 'domains': {
      const result = await request({ ...common, method: 'GET', path: '/admin/git-domains' });
      outputResult(result, globals);
      return;
    }
    case 'default-list': {
      const result = await request({ ...common, method: 'GET', path: '/admin/git-default-credentials' });
      outputResult(result, globals);
      return;
    }
    case 'default-create': {
      const domain = requireString(flags, 'domain', 'Git 域名');
      const accessToken = requireString(flags, 'access-token', 'Access Token');
      const description = optionalString(flags, 'description');
      const result = await request({
        ...common,
        method: 'POST',
        path: '/admin/git-default-credentials',
        body: { domain, accessToken, description },
      });
      outputResult(result, globals);
      return;
    }
    case 'default-update': {
      const id = requireNumber(flags, 'id', '凭证 ID');
      const body = {};
      const accessToken = optionalString(flags, 'access-token');
      const description = optionalString(flags, 'description');
      if (accessToken !== undefined) body.accessToken = accessToken;
      if (description !== undefined) body.description = description;
      if (Object.keys(body).length === 0) {
        throw createCliError('请至少提供 --access-token 或 --description');
      }
      const result = await request({
        ...common,
        method: 'PUT',
        path: `/admin/git-default-credentials/${id}`,
        body,
      });
      outputResult(result, globals);
      return;
    }
    case 'default-delete': {
      const id = requireNumber(flags, 'id', '凭证 ID');
      const result = await request({
        ...common,
        method: 'DELETE',
        path: `/admin/git-default-credentials/${id}`,
      });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 git 子命令: ${subcommand}\n${HELP}`);
  }
}

module.exports = { handle, HELP };
