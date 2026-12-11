'use strict';

const {
  createCliError,
  requireNumber,
  requireString,
  getString,
  getNumber,
  getBool01,
  pickDefined,
  hasHelp,
} = require('../args');
const { request } = require('../http');
const { outputResult } = require('../output');

const HELP = `用法:
  mao model list-active [--model-type text|decision]
  mao model default
  mao model list [--page] [--size] [--keyword] [--provider] [--status] [--model-type text|image|audio|decision] [--supports-vision] [--is-default] [--client-visible 0|1]
  mao model get --id <id>
  mao model providers
  mao model ecp-availability
  mao model create --name --provider --base-url [--api-key] --model-id [--auth-type api_key|ecp] [--model-type text|image|audio|decision] [--api-protocol] [--effort] [--client-impersonation] [--context-window-tokens] [--max-request-body-bytes] [--supports-vision 0|1] [--is-default 0|1] [--client-visible 0|1] [--price-input <n>] [--price-cache-read <n>] [--price-cache-write <n>] [--price-output <n>]
  mao model update --id [--name] [--provider] [--base-url] [--api-key] [--model-id] [--auth-type api_key|ecp] [--model-type text|image|audio|decision] [--api-protocol] [--effort] [--client-impersonation] [--context-window-tokens] [--max-request-body-bytes] [--supports-vision] [--is-default] [--client-visible 0|1] [--price-input <n>] [--price-cache-read <n>] [--price-cache-write <n>] [--price-output <n>]
  mao model delete --id
  mao model set-status --id --status
  mao model test --id
`;

/** 价格为每百万 token 成本单位；非负、最多 6 位小数且不超过 999999.999999（与列定义 DECIMAL(12,6) 一致）。 */
function modelPrice(flags, name, label) {
  const value = getNumber(flags, name);
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < 0) {
    throw createCliError(`参数 --${name} 必须是非负数字`);
  }
  if (value > 999999.999999) {
    throw createCliError(`参数 --${name} 不能超过 999999.999999`);
  }
  if (Number(value.toFixed(6)) !== value) {
    throw createCliError(`参数 --${name} 最多保留 6 位小数（超出会被四舍五入）`);
  }
  return value;
}

function modelBody(flags, { requireAll = false } = {}) {
  const authType = getString(flags, 'auth-type');
  if (authType !== undefined && authType !== 'api_key' && authType !== 'ecp') {
    throw createCliError('参数 --auth-type 只能是 api_key 或 ecp');
  }
  const modelType = getString(flags, 'model-type');
  if (modelType !== undefined && !['text', 'image', 'audio', 'decision'].includes(modelType)) {
    throw createCliError('参数 --model-type 只能是 text、image、audio 或 decision');
  }
  if (requireAll) {
    return pickDefined({
      name: requireString(flags, 'name', '显示名称'),
      provider: requireString(flags, 'provider', '提供商'),
      baseUrl: requireString(flags, 'base-url', '模型 API Base URL'),
      // ecp 模式不使用固定 API Key：未传时按空串提交（后端允许；需系统已启用 ECP 飞书登录）。
      apiKey: authType === 'ecp' ? (getString(flags, 'api-key') ?? '') : requireString(flags, 'api-key', 'API Key'),
      modelId: requireString(flags, 'model-id', '模型 ID'),
      authType,
      modelType,
      apiProtocol: getString(flags, 'api-protocol'),
      effort: getString(flags, 'effort'),
      clientImpersonation: getString(flags, 'client-impersonation'),
      contextWindowTokens: getNumber(flags, 'context-window-tokens'),
      maxRequestBodyBytes: getNumber(flags, 'max-request-body-bytes'),
      supportsVision: getBool01(flags, 'supports-vision'),
      isDefault: getBool01(flags, 'is-default'),
      clientVisible: getBool01(flags, 'client-visible'),
      priceInput: modelPrice(flags, 'price-input', '输入价格'),
      priceCacheRead: modelPrice(flags, 'price-cache-read', '缓存读价格'),
      priceCacheWrite: modelPrice(flags, 'price-cache-write', '缓存写价格'),
      priceOutput: modelPrice(flags, 'price-output', '输出价格'),
    });
  }
  return pickDefined({
    name: getString(flags, 'name'),
    provider: getString(flags, 'provider'),
    baseUrl: getString(flags, 'base-url'),
    apiKey: getString(flags, 'api-key'),
    modelId: getString(flags, 'model-id'),
    authType,
    modelType,
    apiProtocol: getString(flags, 'api-protocol'),
    effort: getString(flags, 'effort'),
    clientImpersonation: getString(flags, 'client-impersonation'),
    contextWindowTokens: getNumber(flags, 'context-window-tokens'),
    maxRequestBodyBytes: getNumber(flags, 'max-request-body-bytes'),
    supportsVision: getBool01(flags, 'supports-vision'),
    isDefault: getBool01(flags, 'is-default'),
    clientVisible: getBool01(flags, 'client-visible'),
    priceInput: modelPrice(flags, 'price-input', '输入价格'),
    priceCacheRead: modelPrice(flags, 'price-cache-read', '缓存读价格'),
    priceCacheWrite: modelPrice(flags, 'price-cache-write', '缓存写价格'),
    priceOutput: modelPrice(flags, 'price-output', '输出价格'),
  });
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
    case 'list-active': {
      const modelType = getString(flags, 'model-type') ?? 'text';
      if (modelType !== 'text' && modelType !== 'decision') {
        throw createCliError('参数 --model-type 只能是 text 或 decision');
      }
      const result = await request({
        ...common,
        method: 'GET',
        path: '/models/active',
        query: { modelType },
      });
      outputResult(result, globals);
      return;
    }
    case 'default': {
      const result = await request({ ...common, method: 'GET', path: '/models/default' });
      outputResult(result, globals);
      return;
    }
    case 'list': {
      const result = await request({
        ...common,
        method: 'GET',
        path: '/models',
        query: pickDefined({
          page: getNumber(flags, 'page'),
          size: getNumber(flags, 'size'),
          keyword: getString(flags, 'keyword'),
          provider: getString(flags, 'provider'),
          status: getNumber(flags, 'status'),
          modelType: getString(flags, 'model-type'),
          supportsVision: getNumber(flags, 'supports-vision'),
          isDefault: getNumber(flags, 'is-default'),
          clientVisible: getNumber(flags, 'client-visible'),
        }),
      });
      outputResult(result, globals);
      return;
    }
    case 'get': {
      const id = requireNumber(flags, 'id', '模型 ID');
      const result = await request({ ...common, method: 'GET', path: `/models/${id}` });
      outputResult(result, globals);
      return;
    }
    case 'providers': {
      const result = await request({ ...common, method: 'GET', path: '/models/providers' });
      outputResult(result, globals);
      return;
    }
    case 'ecp-availability': {
      const result = await request({ ...common, method: 'GET', path: '/models/ecp-availability' });
      outputResult(result, globals);
      return;
    }
    case 'create': {
      const body = modelBody(flags, { requireAll: true });
      const result = await request({ ...common, method: 'POST', path: '/models', body });
      outputResult(result, globals);
      return;
    }
    case 'update': {
      const id = requireNumber(flags, 'id', '模型 ID');
      const body = modelBody(flags, { requireAll: false });
      const result = await request({ ...common, method: 'PUT', path: `/models/${id}`, body });
      outputResult(result, globals);
      return;
    }
    case 'delete': {
      const id = requireNumber(flags, 'id', '模型 ID');
      const result = await request({ ...common, method: 'DELETE', path: `/models/${id}` });
      outputResult(result, globals);
      return;
    }
    case 'set-status': {
      const id = requireNumber(flags, 'id', '模型 ID');
      const status = requireNumber(flags, 'status', '状态');
      const result = await request({
        ...common,
        method: 'PATCH',
        path: `/models/${id}/status`,
        body: { status },
      });
      outputResult(result, globals);
      return;
    }
    case 'test': {
      const id = requireNumber(flags, 'id', '模型 ID');
      const result = await request({ ...common, method: 'POST', path: `/models/${id}/test`, body: {} });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 model 子命令: ${subcommand}\n${HELP}`);
  }
}

module.exports = { handle, HELP };
