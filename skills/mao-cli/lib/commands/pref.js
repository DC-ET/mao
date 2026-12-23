'use strict';

const {
  createCliError,
  requireString,
  optionalString,
  optionalNumber,
  optionalBoolean,
  parseJsonFlag,
  repeatedStrings,
  hasHelp,
} = require('../args');
const { request } = require('../http');
const { outputResult } = require('../output');

const HELP = `用法:
  mao pref task-panel get
  mao pref task-panel set [--folded-groups a,b] [--group-aliases '{"g":"别名"}'] [--group-avatars '{"g":"/uploads/a.png"}'] [--group-avatar 'g=/uploads/a.png' ...] [--expected-version <n>]
  mao pref task-notification get
  mao pref task-notification set --enabled true|false [--channel DINGTALK|FEISHU|EMAIL] [--webhook-url <url>]
  mao pref task-notification test --channel DINGTALK|FEISHU|EMAIL [--webhook-url <url>]
  mao pref weixin get
  mao pref weixin set --enabled true|false
  mao pref notification-events get
  mao pref notification-events set [--task-completed true|false] [--task-failed true|false] [--question-pending true|false] [--approval-pending true|false] [--budget-warn true|false] [--open-api-call-failed true|false] [--scheduled-task-paused true|false] [--trigger-disabled true|false] [--watcher-disabled true|false] [--token-disabled true|false] [--weixin-reply-window-closed true|false]
`;

const NOTIFICATION_CHANNELS = new Set(['DINGTALK', 'FEISHU', 'EMAIL']);

/** 后端偏好冲突错误码（PREFERENCE_CONFLICT），用于单键增量写入的自动重试。 */
const PREFERENCE_CONFLICT_CODE = 3032;
/** 单键增量写入的最大尝试次数：首次 + 冲突后重取重试 2 次。 */
const AVATAR_PATCH_MAX_ATTEMPTS = 3;

function normalizeChannel(value) {
  if (value === undefined) return undefined;
  const normalized = value.toUpperCase();
  if (!NOTIFICATION_CHANNELS.has(normalized)) {
    throw createCliError('--channel 必须是 DINGTALK、FEISHU 或 EMAIL');
  }
  return normalized;
}

/** 服务端返回的分组 map 归一：只保留字符串值，其余视为空表。 */
function readStringMap(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') result[key] = item;
  }
  return result;
}

/**
 * 解析可重复的 `--group-avatar 'key=url'`。
 * 空 url 表示删除该分组头像（恢复字母头像）；同一 key 重复指定视为参数错误。
 */
function parseAvatarPatches(values) {
  const patch = {};
  for (const raw of values) {
    const text = String(raw ?? '');
    const sep = text.indexOf('=');
    if (sep === -1) {
      throw createCliError(
        `--group-avatar 需要 <分组 key>=<头像 URL>，收到: ${text}（恢复字母头像请传空值，如 'CLOUD:mao='）`,
      );
    }
    const key = text.slice(0, sep).trim();
    const url = text.slice(sep + 1).trim();
    if (key === '') {
      throw createCliError(`--group-avatar 缺少分组 key: ${text}`);
    }
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      throw createCliError(`--group-avatar 重复指定同一分组: ${key}`);
    }
    patch[key] = url;
  }
  return patch;
}

/**
 * 单键增量写头像：先读现有整表，合并本次改动，再带 version 提交。
 * groupAvatars 是整表覆盖语义，直接提交单条会抹掉其他分组的头像——这里靠读改写避免。
 * 没显式指定 --expected-version 时按读到的版本做乐观锁，冲突就重取合并再试。
 */
async function saveWithAvatarPatch(common, baseBody, patch, expectedVersion) {
  const strictVersion = expectedVersion !== undefined;
  for (let attempt = 1; ; attempt += 1) {
    const current = await request({ ...common, method: 'GET', path: '/user-preferences/task-panel' });
    const merged = readStringMap(current?.data?.groupAvatars);
    for (const [key, url] of Object.entries(patch)) {
      if (url === '') delete merged[key];
      else merged[key] = url;
    }
    const body = { ...baseBody, groupAvatars: merged };
    const lockVersion = strictVersion ? expectedVersion : current?.data?.version;
    if (typeof lockVersion === 'number') body.expectedVersion = lockVersion;
    try {
      return await request({ ...common, method: 'PUT', path: '/user-preferences/task-panel', body });
    } catch (err) {
      // 显式传版本是严格 CAS，冲突就该让用户看到；自动读取的版本才重取合并。
      if (!strictVersion && err?.code === PREFERENCE_CONFLICT_CODE && attempt < AVATAR_PATCH_MAX_ATTEMPTS) {
        continue;
      }
      throw err;
    }
  }
}

async function handle(ctx) {
  const { subcommand, rest, flags, globals } = ctx;
  if (!subcommand || hasHelp(flags)) {
    process.stdout.write(HELP);
    return;
  }

  if (subcommand !== 'task-panel' && subcommand !== 'task-notification' && subcommand !== 'weixin' && subcommand !== 'notification-events') {
    throw createCliError(`未知 pref 子命令: ${subcommand}\n${HELP}`);
  }

  const action = rest[0];
  if (!action || hasHelp(flags)) {
    process.stdout.write(HELP);
    return;
  }

  const common = {
    baseUrl: globals.baseUrl,
    token: globals.token,
    timeoutMs: globals.timeoutMs,
  };

  if (subcommand === 'task-panel') switch (action) {
    case 'get': {
      const result = await request({
        ...common,
        method: 'GET',
        path: '/user-preferences/task-panel',
      });
      outputResult(result, globals);
      return;
    }
    case 'set': {
      // 后端语义：不传的字段保留已有值；显式传 [] / {} 才清空。
      // --folded-groups 传空字符串表示显式清空（parseCsv 对空串返回 undefined，表达不了清空，这里单独拆分）。
      const foldedRaw = optionalString(flags, 'folded-groups');
      const groupAliases = parseJsonFlag(flags, 'group-aliases');
      if (groupAliases !== undefined && (typeof groupAliases !== 'object' || groupAliases === null || Array.isArray(groupAliases))) {
        throw createCliError('--group-aliases 必须是 JSON 对象，如 \'{"g1":"研发"}\'');
      }
      const groupAvatars = parseJsonFlag(flags, 'group-avatars');
      if (groupAvatars !== undefined && (typeof groupAvatars !== 'object' || groupAvatars === null || Array.isArray(groupAvatars))) {
        throw createCliError('--group-avatars 必须是 JSON 对象，如 \'{"g1":"/uploads/a.png"}\'');
      }
      // --group-avatar 是单键增量（可重复）：groupAvatars 整表覆盖，改一条不能连带抹掉其他分组。
      const avatarFlagValues = repeatedStrings(ctx.repeated, 'group-avatar');
      const avatarPatch = avatarFlagValues === undefined ? undefined : parseAvatarPatches(avatarFlagValues);
      if (groupAvatars !== undefined && avatarPatch !== undefined) {
        throw createCliError('--group-avatars（整表）与 --group-avatar（单键）不能同时使用');
      }
      const expectedVersion = optionalNumber(flags, 'expected-version');
      const body = {};
      if (foldedRaw !== undefined) body.foldedGroups = foldedRaw.split(',').map((s) => s.trim()).filter(Boolean);
      if (groupAliases !== undefined) body.groupAliases = groupAliases;
      if (groupAvatars !== undefined) body.groupAvatars = groupAvatars;
      if (body.foldedGroups === undefined && groupAliases === undefined && groupAvatars === undefined && avatarPatch === undefined) {
        throw createCliError('至少提供一个要保存的字段：--folded-groups / --group-aliases / --group-avatars / --group-avatar');
      }
      if (avatarPatch !== undefined) {
        const result = await saveWithAvatarPatch(common, body, avatarPatch, expectedVersion);
        outputResult(result, globals);
        return;
      }
      if (expectedVersion !== undefined) body.expectedVersion = expectedVersion;
      const result = await request({
        ...common,
        method: 'PUT',
        path: '/user-preferences/task-panel',
        body,
      });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 pref task-panel 子命令: ${action}\n${HELP}`);
  }

  if (subcommand === 'notification-events') switch (action) {
    case 'get': {
      const result = await request({
        ...common,
        method: 'GET',
        path: '/user-preferences/notification-events',
      });
      outputResult(result, globals);
      return;
    }
    case 'set': {
      const mapping = [
        ['task-completed', 'taskCompletedEnabled'],
        ['task-failed', 'taskFailedEnabled'],
        ['question-pending', 'questionPendingEnabled'],
        ['approval-pending', 'approvalPendingEnabled'],
        ['budget-warn', 'budgetWarnEnabled'],
        ['open-api-call-failed', 'openApiCallFailedEnabled'],
        ['scheduled-task-paused', 'scheduledTaskPausedEnabled'],
        ['trigger-disabled', 'triggerDisabledEnabled'],
        ['watcher-disabled', 'watcherDisabledEnabled'],
        ['token-disabled', 'tokenDisabledEnabled'],
        ['weixin-reply-window-closed', 'weixinReplyWindowClosedEnabled'],
      ];
      const body = {};
      for (const [flag, field] of mapping) {
        const value = optionalBoolean(flags, flag);
        if (value !== undefined) body[field] = value;
      }
      if (Object.keys(body).length === 0) {
        throw createCliError('至少提供一个场景开关，例如 --budget-warn false');
      }
      const result = await request({
        ...common,
        method: 'PUT',
        path: '/user-preferences/notification-events',
        body,
      });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 pref notification-events 子命令: ${action}\n${HELP}`);
  }

  if (subcommand === 'weixin') switch (action) {
    case 'get': {
      const result = await request({
        ...common,
        method: 'GET',
        path: '/user-preferences/weixin',
      });
      outputResult(result, globals);
      return;
    }
    case 'set': {
      const enabled = optionalBoolean(flags, 'enabled');
      if (enabled === undefined) {
        throw createCliError('缺少必填参数 --enabled（是否启用微信语音回复）');
      }
      const result = await request({
        ...common,
        method: 'PUT',
        path: '/user-preferences/weixin',
        body: { voiceReply: enabled },
      });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 pref weixin 子命令: ${action}\n${HELP}`);
  }

  switch (action) {
    case 'get': {
      const result = await request({
        ...common,
        method: 'GET',
        path: '/user-preferences/task-notification',
      });
      outputResult(result, globals);
      return;
    }
    case 'set': {
      const enabled = optionalBoolean(flags, 'enabled');
      if (enabled === undefined) {
        throw createCliError('缺少必填参数 --enabled（是否启用通知）');
      }
      const channel = normalizeChannel(optionalString(flags, 'channel'));
      const webhookUrl = optionalString(flags, 'webhook-url');
      const body = { enabled };
      if (channel !== undefined) body.channel = channel;
      if (webhookUrl !== undefined) body.webhookUrl = webhookUrl;
      const result = await request({
        ...common,
        method: 'PUT',
        path: '/user-preferences/task-notification',
        body,
      });
      outputResult(result, globals);
      return;
    }
    case 'test': {
      const channel = normalizeChannel(requireString(flags, 'channel', '通知渠道'));
      const webhookUrl = optionalString(flags, 'webhook-url');
      const body = { channel };
      if (webhookUrl !== undefined) body.webhookUrl = webhookUrl;
      const result = await request({
        ...common,
        method: 'POST',
        path: '/user-preferences/task-notification/test',
        body,
      });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 pref task-notification 子命令: ${action}\n${HELP}`);
  }
}

module.exports = { handle, HELP };
