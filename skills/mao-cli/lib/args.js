'use strict';

function createCliError(message, exitCode = 1) {
  const err = new Error(message);
  err.exitCode = exitCode;
  return err;
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  // 同名参数出现多次时的全部取值（按出现顺序）。flags 保持「后者胜出」的既有语义，
  // 只有需要累加的参数（如 --group-avatar 可重复传多条）才读 repeated。
  const repeated = {};
  const setFlag = (key, value) => {
    flags[key] = value;
    if (Object.prototype.hasOwnProperty.call(repeated, key)) {
      repeated[key].push(value);
    } else {
      repeated[key] = [value];
    }
  };
  let i = 0;

  while (i < argv.length) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        const key = token.slice(2, eq);
        setFlag(key, token.slice(eq + 1));
        i += 1;
        continue;
      }
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        setFlag(key, true);
        i += 1;
        continue;
      }
      setFlag(key, next);
      i += 2;
      continue;
    }
    if (token === '-h') {
      setFlag('help', true);
      setFlag('h', true);
      i += 1;
      continue;
    }
    if (token.startsWith('-') && token.length === 2) {
      const key = token.slice(1);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        setFlag(key, true);
        i += 1;
        continue;
      }
      setFlag(key, next);
      i += 2;
      continue;
    }
    positionals.push(token);
    i += 1;
  }

  return { positionals, flags, repeated };
}

/** 重复参数的全部取值；裸 flag（true）按空串返回，调用方自行判空报错。 */
function repeatedStrings(repeated, name) {
  const list = repeated ? repeated[name] : undefined;
  if (list === undefined) return undefined;
  return list.map((value) => (value === true ? '' : String(value)));
}

function hasHelp(flags) {
  return Boolean(flags.help || flags.h);
}

function getFlag(flags, ...names) {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(flags, name) && flags[name] !== undefined) {
      return flags[name];
    }
  }
  return undefined;
}

function requireString(flags, name, label) {
  const value = getFlag(flags, name);
  if (value === undefined || value === true || String(value).trim() === '') {
    throw createCliError(`缺少必填参数 --${name}${label ? `（${label}）` : ''}`);
  }
  return String(value);
}

function optionalString(flags, name) {
  const value = getFlag(flags, name);
  if (value === undefined || value === true) return undefined;
  return String(value);
}

function optionalNumber(flags, name) {
  const value = optionalString(flags, name);
  if (value === undefined) return undefined;
  // 空串/纯空白按「未提供」处理（对齐下方 getNumber 的空串口径）：shell 里 --id="$EMPTY"、
  // --timeout-ms= 很常见，Number('') === 0 会把缺参静默变成 0。数字链专用，不动 optionalString
  // 的全局语义（PATCH 型字段如 --description= 传空串仍有「清空/报错」语义）。
  const text = String(value).trim();
  if (text === '') return undefined;
  const num = Number(text);
  if (!Number.isFinite(num)) {
    throw createCliError(`参数 --${name} 必须是数字`);
  }
  return num;
}

function requireNumber(flags, name, label) {
  const value = optionalNumber(flags, name);
  if (value === undefined) {
    throw createCliError(`缺少必填参数 --${name}${label ? `（${label}）` : ''}`);
  }
  return value;
}

/**
 * 会话 id 取值：正整数，或 current（读平台注入的 MAO_SESSION_ID）。
 * 平台在 Mao 会话 shell / 交互终端里注入 MAO_SESSION_ID；本地裸环境没有时要求显式数字。
 */
function resolveSessionIdValue(name, raw) {
  const text = String(raw).trim();
  if (text === 'current') {
    const fromEnv = process.env.MAO_SESSION_ID;
    const num = Number(fromEnv);
    if (fromEnv === undefined || fromEnv === '' || !Number.isInteger(num) || num <= 0) {
      throw createCliError(`--${name} current 需要 MAO_SESSION_ID 环境变量（在 Mao 会话 shell / 终端中自动注入），或显式传数字会话 id`);
    }
    return num;
  }
  const num = Number(text);
  if (!Number.isInteger(num) || num <= 0) {
    throw createCliError(`参数 --${name} 必须是正整数（执行会话 id）或 current，收到: ${raw}`);
  }
  return num;
}

function optionalSessionId(flags, name = 'session-id') {
  const value = optionalString(flags, name);
  if (value === undefined) return undefined;
  return resolveSessionIdValue(name, value);
}

function requireSessionId(flags, name = 'session-id', label = '会话 ID') {
  const value = optionalSessionId(flags, name);
  if (value === undefined) {
    throw createCliError(`缺少必填参数 --${name}${label ? `（${label}）` : ''}`);
  }
  return value;
}

function optionalBoolean(flags, name) {
  const value = getFlag(flags, name);
  if (value === undefined) return undefined;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  throw createCliError(`参数 --${name} 必须是 true/false`);
}

// 全局开关要认 --json=false / --raw=0 这类显式取假（Boolean('false') 曾恒为真）；
// 裸 flag 后紧跟位置参数时 parseArgs 会把位置参数当值吞掉
// （['--raw','session','list'] → flags.raw === 'session'），这类非布尔文本按「真」
// 处理，保持原 Boolean() 口径，不抛错。
function globalBool(flags, name) {
  try {
    return optionalBoolean(flags, name) ?? false;
  } catch {
    return true;
  }
}

function parseCsv(value) {
  if (value === undefined || value === null || value === '') return undefined;
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseJsonFlag(flags, name) {
  const value = optionalString(flags, name);
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    throw createCliError(`参数 --${name} 必须是合法 JSON`);
  }
}

function extractGlobalOptions(flags, { reserveBaseUrl = false } = {}) {
  return {
    baseUrl: reserveBaseUrl ? undefined : optionalString(flags, 'base-url'),
    token: optionalString(flags, 'token'),
    json: globalBool(flags, 'json'),
    raw: globalBool(flags, 'raw'),
    timeoutMs: optionalNumber(flags, 'timeout-ms'),
    help: hasHelp(flags),
  };
}

function hasFlag(flags, name) {
  return flags[name] === true || flags[name] === 'true' || flags[name] === '';
}

function getString(flags, name, fallback) {
  const v = flags[name];
  if (v === undefined || v === true) return fallback;
  return String(v);
}

function getNumber(flags, name, fallback) {
  const v = flags[name];
  if (v === undefined || v === true || v === '') return fallback;
  const n = Number(v);
  if (Number.isNaN(n)) {
    throw createCliError(`参数 --${name} 必须是数字，收到: ${v}`);
  }
  return n;
}

function getBool01(flags, name) {
  const v = flags[name];
  if (v === undefined) return undefined;
  if (v === true || v === '1' || v === 'true') return 1;
  if (v === false || v === '0' || v === 'false') return 0;
  const n = Number(v);
  if (n === 0 || n === 1) return n;
  throw createCliError(`参数 --${name} 必须是 0 或 1，收到: ${v}`);
}

function getBool(flags, name) {
  const v = flags[name];
  if (v === undefined) return undefined;
  if (v === true || v === 'true' || v === '1') return true;
  if (v === false || v === 'false' || v === '0') return false;
  throw createCliError(`参数 --${name} 必须是 true/false 或 0/1，收到: ${v}`);
}

function getStringList(flags, name) {
  const v = flags[name];
  if (v === undefined || v === true) return undefined;
  const s = String(v).trim();
  if (!s) return [];
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

function getNumberList(flags, name) {
  const list = getStringList(flags, name);
  if (list === undefined) return undefined;
  return list.map((x) => {
    const n = Number(x);
    if (Number.isNaN(n)) {
      throw createCliError(`参数 --${name} 含非法数字: ${x}`);
    }
    return n;
  });
}

function requireFlag(flags, name, label) {
  return requireString(flags, name, label);
}

function pickDefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

module.exports = {
  createCliError,
  parseArgs,
  hasHelp,
  hasFlag,
  getFlag,
  requireString,
  requireFlag,
  optionalString,
  optionalNumber,
  requireNumber,
  optionalSessionId,
  requireSessionId,
  resolveSessionIdValue,
  optionalBoolean,
  parseCsv,
  parseJsonFlag,
  extractGlobalOptions,
  getString,
  getNumber,
  getBool01,
  getBool,
  getStringList,
  getNumberList,
  pickDefined,
  repeatedStrings,
};
