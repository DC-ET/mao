'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createCliError,
  requireString,
  requireNumber,
  optionalString,
  optionalNumber,
  optionalBoolean,
  requireSessionId,
  hasHelp,
} = require('../args');
const { request } = require('../http');
const { outputResult, printJson, printText } = require('../output');

const HELP = `用法:
  mao session list [--keyword] [--status]
  mao session groups [--keyword] [--status] [--preview-limit]
  mao session list --group-key <key> [--keyword] [--status] [--offset] [--limit]
  mao session get --id <id>
  mao session create --agent-id <id> --execution-mode LOCAL|CLOUD [选项...]   # 可选 --source web|embed|desktop|cli|android、--target-device-id/name、--current-device-id
  mao session update --id <id> [--title] [--summary] [--project-key] [--permission-level] [--model-id] [--agent-id] [--memory-injection-disabled true|false] [--avatar-url <路径|URL> | --clear-avatar]
  mao session delete --id <id>
  mao session mark-read --id <id>
  mao session archive --id <id>
  mao session unarchive --id <id>
  mao session send --id <id|current> --content <文本> [--event-id <id>] [--model-id <n>] [--wait] [--timeout <秒>]
  mao session answer --id <id|current> [--request-id <rid>] --answers <JSON> [--wait] [--timeout <秒>]
  mao session dashboard
  mao session cloud-projects
  mao session side-tasks --id <id>
  mao session subagents --id <id>
  mao session promote-side-task --id <id>   将边路任务会话提升为主会话

说明:
  create  未显式传 --permission-level 默认 PROXY、--source 默认 cli；本机存在 ~/.mao/agent-cli/device.json 时自动填 currentDeviceId
  send    发送一条文本消息（异步受理即返回）；--wait 轮询到完成/待人工处理/失败/超时
  answer  回答当前待答问题；未传 --request-id 时自动取唯一的 pendingQuestions[].requestId
          --wait 退出码：0 完成、1 失败/取消、3 等待人工处理（提问/审批）、124 超时
`;

const PERMISSION_LEVELS = new Set(['READ_ONLY', 'READ_WRITE', 'SMART', 'PROXY', 'FULL']);
const EXECUTION_MODES = new Set(['LOCAL', 'CLOUD']);
const WORKSPACE_MODES = new Set(['new', 'existing', 'git']);
const CLIENT_SOURCES = new Set(['web', 'embed', 'desktop', 'cli', 'android']);
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const WAIT_DEFAULT_TIMEOUT_SEC = 600;
const WAIT_POLL_INTERVAL_MS = 2000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function exitSignal(exitCode) {
  const err = new Error('');
  err.exitCode = exitCode;
  return err;
}

function readAgentCliDeviceId(file) {
  const deviceFile = file ?? path.join(os.homedir(), '.mao', 'agent-cli', 'device.json');
  try {
    const raw = JSON.parse(fs.readFileSync(deviceFile, 'utf8'));
    if (typeof raw?.id !== 'string') return undefined;
    const id = raw.id.trim();
    return DEVICE_ID_PATTERN.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

function resolveWaitTimeoutSeconds(flags) {
  if (flags?.timeout === true) {
    throw createCliError('--timeout 需要数字值（秒，0 表示不限时；负数请用 --timeout=<值>）');
  }
  const value = optionalNumber(flags, 'timeout');
  if (value === undefined) return WAIT_DEFAULT_TIMEOUT_SEC;
  if (!Number.isFinite(value) || value < 0) {
    throw createCliError('--timeout 必须是非负数字（秒，0 表示不限时）');
  }
  return value;
}

function normalizeMessageContent(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('')
      .trim();
  }
  return '';
}

/** 取最新一页消息中最后一条可见 ASSISTANT 非空文本；跳过 pending-ask-* 伪消息与空文本/工具行。 */
function extractLastAssistantText(data) {
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data?.messages)
      ? data.messages
      : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (!message || message.role !== 'ASSISTANT') continue;
    if (String(message.id ?? '').startsWith('pending-ask-')) continue;
    const text = normalizeMessageContent(message.content);
    if (text) return text;
  }
  return '';
}

function classifySessionForWait(session) {
  const pendingQuestions = Array.isArray(session?.pendingQuestions) ? session.pendingQuestions : [];
  if (pendingQuestions.length > 0) {
    return { kind: 'questions', pendingQuestions };
  }
  const pendingApprovalCount = Number(session?.pendingApprovalCount) || 0;
  if (pendingApprovalCount > 0 || session?.phase === 'WAITING_APPROVAL') {
    return { kind: 'approval', pendingApprovalCount };
  }
  if (session?.phase === 'COMPLETED') {
    return { kind: 'completed', phase: 'COMPLETED' };
  }
  if (session?.phase === 'FAILED' || session?.phase === 'CANCELLED') {
    return { kind: 'failed', phase: session.phase };
  }
  return { kind: 'pending' };
}

function emitWaitOutput(globals, value, text) {
  if (globals?.json) {
    printJson(value);
  } else {
    printText(text);
  }
}

async function fetchLastAssistantText(common, sessionId) {
  try {
    const result = await request({
      ...common,
      method: 'GET',
      path: `/sessions/${sessionId}/messages`,
    });
    return extractLastAssistantText(result?.data);
  } catch (err) {
    process.stderr.write(`[session ${sessionId}] 读取最新消息失败：${err?.message || err}\n`);
    return '';
  }
}

async function waitForSession(options) {
  const {
    common,
    sessionId,
    accepted = {},
    globals,
    timeoutSec,
    pollIntervalMs = WAIT_POLL_INTERVAL_MS,
    sleepFn = sleep,
    nowFn = Date.now,
  } = options;
  const startedAt = nowFn();
  let lastLoggedPhase;

  for (;;) {
    const detailResult = await request({
      ...common,
      method: 'GET',
      path: `/sessions/${sessionId}`,
    });
    const session = detailResult?.data ?? {};
    const phase = session.phase;
    if (phase !== lastLoggedPhase) {
      process.stderr.write(`[session ${sessionId}] 等待执行完成（phase=${phase ?? 'UNKNOWN'}）...\n`);
      lastLoggedPhase = phase;
    }

    const state = classifySessionForWait(session);
    if (state.kind === 'questions') {
      const value = { ...accepted, phase: phase ?? null, waiting: 'question', pendingQuestions: state.pendingQuestions };
      const lines = [`会话 #${sessionId} 等待回答问题（${state.pendingQuestions.length} 个）`];
      for (const question of state.pendingQuestions) {
        const count = Array.isArray(question?.questions) ? question.questions.length : 0;
        lines.push(`  - requestId: ${question?.requestId ?? ''}${count ? `（${count} 个问题）` : ''}`);
      }
      lines.push(`查看详情: mao session get --id ${sessionId}`);
      lines.push(`提交回答: mao session answer --id ${sessionId} --request-id <requestId> --answers '<JSON 数组>'`);
      emitWaitOutput(globals, value, lines.join('\n'));
      throw exitSignal(3);
    }

    if (state.kind === 'approval') {
      const value = {
        ...accepted,
        phase: phase ?? null,
        waiting: 'approval',
        pendingApprovalCount: state.pendingApprovalCount,
      };
      const text = `会话 #${sessionId} 等待审批（${state.pendingApprovalCount} 个）\n`
        + `请到对应客户端处理审批，或运行: mao session get --id ${sessionId}`;
      emitWaitOutput(globals, value, text);
      throw exitSignal(3);
    }

    if (state.kind === 'completed') {
      const lastMessage = await fetchLastAssistantText(common, sessionId);
      const value = { ...accepted, phase: 'COMPLETED', lastMessage };
      const text = lastMessage
        ? `会话 #${sessionId} 已完成\n${lastMessage}`
        : `会话 #${sessionId} 已完成`;
      emitWaitOutput(globals, value, text);
      return value;
    }

    if (state.kind === 'failed') {
      const failureReason = session.failureReason ?? null;
      const value = { ...accepted, phase: state.phase, failureReason };
      const label = state.phase === 'CANCELLED' ? '已取消' : '执行失败';
      const text = `会话 #${sessionId} ${label}${failureReason ? `：${failureReason}` : ''}`;
      emitWaitOutput(globals, value, text);
      throw exitSignal(1);
    }

    const elapsedMs = nowFn() - startedAt;
    if (timeoutSec > 0 && elapsedMs >= timeoutSec * 1000) {
      throw createCliError(`等待会话 #${sessionId} 超时（${timeoutSec} 秒）`, 124);
    }
    let waitMs = pollIntervalMs;
    if (timeoutSec > 0) {
      waitMs = Math.min(pollIntervalMs, Math.max(0, timeoutSec * 1000 - elapsedMs));
    }
    await sleepFn(waitMs);
  }
}

async function handle(ctx) {
  const { subcommand, flags, globals, pollIntervalMs } = ctx;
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
      const result = await request({
        ...common,
        method: 'GET',
        path: '/sessions',
        query: {
          groupKey: optionalString(flags, 'group-key'),
          keyword: optionalString(flags, 'keyword'),
          status: optionalString(flags, 'status'),
          offset: optionalNumber(flags, 'offset'),
          limit: optionalNumber(flags, 'limit'),
        },
      });
      outputResult(result, globals);
      return;
    }
    case 'groups': {
      const result = await request({
        ...common,
        method: 'GET',
        path: '/sessions/groups',
        query: {
          keyword: optionalString(flags, 'keyword'),
          status: optionalString(flags, 'status'),
          previewLimit: optionalNumber(flags, 'preview-limit'),
        },
      });
      outputResult(result, globals);
      return;
    }
    case 'get': {
      const id = requireNumber(flags, 'id', '会话 ID');
      const result = await request({ ...common, method: 'GET', path: `/sessions/${id}` });
      outputResult(result, globals);
      return;
    }
    case 'create': {
      const agentId = requireNumber(flags, 'agent-id', 'Agent ID');
      const executionMode = requireString(flags, 'execution-mode', '执行模式 LOCAL|CLOUD').toUpperCase();
      if (!EXECUTION_MODES.has(executionMode)) {
        throw createCliError('--execution-mode 必须是 LOCAL 或 CLOUD');
      }
      const permissionLevel = optionalString(flags, 'permission-level') ?? 'PROXY';
      if (!PERMISSION_LEVELS.has(permissionLevel)) {
        throw createCliError('--permission-level 必须是 READ_ONLY|READ_WRITE|SMART|PROXY|FULL');
      }
      const workspaceMode = optionalString(flags, 'workspace-mode');
      if (workspaceMode && !WORKSPACE_MODES.has(workspaceMode)) {
        throw createCliError('--workspace-mode 必须是 new|existing|git');
      }
      const source = optionalString(flags, 'source') ?? 'cli';
      if (source && !CLIENT_SOURCES.has(source)) {
        throw createCliError('--source 必须是 web|embed|desktop|cli|android');
      }
      const currentDeviceId = optionalString(flags, 'current-device-id') ?? readAgentCliDeviceId();

      const body = {
        agentId,
        executionMode,
        title: optionalString(flags, 'title'),
        workspace: optionalString(flags, 'workspace'),
        permissionLevel,
        modelId: optionalNumber(flags, 'model-id'),
        workspaceMode,
        cloudProjectKey: optionalString(flags, 'cloud-project-key'),
        gitCloneUrl: optionalString(flags, 'git-clone-url'),
        gitBranch: optionalString(flags, 'git-branch'),
        isGit: optionalBoolean(flags, 'is-git'),
        platform: optionalString(flags, 'platform'),
        shell: optionalString(flags, 'shell'),
        osVersion: optionalString(flags, 'os-version'),
        source,
        targetDeviceId: optionalString(flags, 'target-device-id'),
        targetDeviceName: optionalString(flags, 'target-device-name'),
        currentDeviceId,
      };

      if (executionMode === 'LOCAL' && !body.workspace) {
        throw createCliError('LOCAL 模式必须提供 --workspace');
      }
      if (executionMode === 'CLOUD') {
        if (!body.workspaceMode) {
          throw createCliError('CLOUD 模式必须提供 --workspace-mode new|existing|git');
        }
        if (body.workspaceMode === 'existing' && !body.cloudProjectKey) {
          throw createCliError('workspace-mode=existing 时必须提供 --cloud-project-key');
        }
        if (body.workspaceMode === 'git' && !body.gitCloneUrl) {
          throw createCliError('workspace-mode=git 时必须提供 --git-clone-url');
        }
      }

      const result = await request({ ...common, method: 'POST', path: '/sessions', body });
      outputResult(result, globals);
      return;
    }
    case 'update': {
      const id = requireNumber(flags, 'id', '会话 ID');
      const body = {};
      const title = optionalString(flags, 'title');
      const summary = optionalString(flags, 'summary');
      const projectKey = optionalString(flags, 'project-key');
      const permissionLevel = optionalString(flags, 'permission-level');
      const modelId = optionalNumber(flags, 'model-id');
      const newAgentId = optionalNumber(flags, 'agent-id');
      const memoryInjectionDisabled = optionalBoolean(flags, 'memory-injection-disabled');
      const avatarUrl = optionalString(flags, 'avatar-url');
      const clearAvatar = (optionalBoolean(flags, 'clear-avatar') ?? false) === true;
      if (avatarUrl !== undefined && String(avatarUrl).trim() === '') {
        throw createCliError('--avatar-url 不能为空：恢复默认头像请用 --clear-avatar');
      }
      if (avatarUrl !== undefined && clearAvatar) {
        throw createCliError('--avatar-url 与 --clear-avatar 不能同时使用');
      }
      if (title !== undefined) body.title = title;
      if (summary !== undefined) body.summary = summary;
      if (projectKey !== undefined) body.projectKey = projectKey;
      if (permissionLevel !== undefined) {
        if (!PERMISSION_LEVELS.has(permissionLevel)) {
          throw createCliError('--permission-level 必须是 READ_ONLY|READ_WRITE|SMART|PROXY|FULL');
        }
        body.permissionLevel = permissionLevel;
      }
      if (modelId !== undefined) body.modelId = modelId;
      if (newAgentId !== undefined) body.agentId = newAgentId;
      if (memoryInjectionDisabled !== undefined) body.memoryInjectionDisabled = memoryInjectionDisabled;
      // 头像与其它字段不同：显式 null 才恢复默认磁贴，不传字段保留原值
      if (avatarUrl !== undefined) body.avatarUrl = avatarUrl;
      if (clearAvatar) body.avatarUrl = null;
      if (Object.keys(body).length === 0) {
        throw createCliError('请至少提供一个更新字段');
      }
      const result = await request({ ...common, method: 'PATCH', path: `/sessions/${id}`, body });
      outputResult(result, globals);
      return;
    }
    case 'delete': {
      const id = requireNumber(flags, 'id', '会话 ID');
      const result = await request({ ...common, method: 'DELETE', path: `/sessions/${id}` });
      outputResult(result, globals);
      return;
    }
    case 'mark-read': {
      const id = requireNumber(flags, 'id', '会话 ID');
      const result = await request({ ...common, method: 'PUT', path: `/sessions/${id}/read` });
      outputResult(result, globals);
      return;
    }
    case 'archive': {
      const id = requireNumber(flags, 'id', '会话 ID');
      const result = await request({ ...common, method: 'PUT', path: `/sessions/${id}/archive` });
      outputResult(result, globals);
      return;
    }
    case 'unarchive': {
      const id = requireNumber(flags, 'id', '会话 ID');
      const result = await request({ ...common, method: 'PUT', path: `/sessions/${id}/unarchive` });
      outputResult(result, globals);
      return;
    }
    case 'dashboard': {
      const result = await request({ ...common, method: 'GET', path: '/sessions/dashboard' });
      outputResult(result, globals);
      return;
    }
    case 'cloud-projects': {
      const result = await request({ ...common, method: 'GET', path: '/sessions/cloud-projects' });
      outputResult(result, globals);
      return;
    }
    case 'side-tasks': {
      const id = requireNumber(flags, 'id', '父会话 ID');
      const result = await request({ ...common, method: 'GET', path: `/sessions/${id}/side-tasks` });
      outputResult(result, globals);
      return;
    }
    case 'subagents': {
      const id = requireNumber(flags, 'id', '父会话 ID');
      const result = await request({ ...common, method: 'GET', path: `/sessions/${id}/subagents` });
      outputResult(result, globals);
      return;
    }
    case 'promote-side-task': {
      const id = requireNumber(flags, 'id', '边路任务会话 ID');
      const result = await request({ ...common, method: 'POST', path: `/sessions/${id}/promote-side-task` });
      outputResult(result, globals);
      return;
    }
    case 'send': {
      const id = requireSessionId(flags, 'id');
      const content = requireString(flags, 'content', '消息内容');
      const body = { content };
      const eventId = optionalString(flags, 'event-id');
      if (eventId !== undefined) body.eventId = eventId;
      const modelId = optionalNumber(flags, 'model-id');
      if (modelId !== undefined) body.modelId = modelId;
      const wait = optionalBoolean(flags, 'wait') ?? false;
      // 先校验超时参数再发 POST：非法参数不得在产生写副作用之后才报错
      const timeoutSec = resolveWaitTimeoutSeconds(flags);
      const result = await request({ ...common, method: 'POST', path: `/sessions/${id}/messages`, body });
      const accepted = result?.data ?? {};
      if (!wait) {
        outputResult(result, globals);
        return;
      }
      if (accepted.queued === true) {
        process.stderr.write(`会话 #${id} 正在运行，消息已排队（queueId=${accepted.queueId ?? '-'}），不进入 --wait 轮询\n`);
        outputResult(result, globals);
        return;
      }
      await waitForSession({
        common,
        sessionId: id,
        accepted,
        globals,
        timeoutSec,
        pollIntervalMs,
      });
      return;
    }
    case 'answer': {
      const id = requireSessionId(flags, 'id');
      const answersText = requireString(flags, 'answers', '回答 JSON 数组');
      let answers;
      try {
        answers = JSON.parse(answersText);
      } catch {
        throw createCliError('--answers 必须是合法 JSON');
      }
      if (!Array.isArray(answers)) {
        throw createCliError('--answers 必须是 JSON 数组');
      }
      const wait = optionalBoolean(flags, 'wait') ?? false;
      // 先校验超时参数再提交回答（甚至早于自动查 pendingQuestions 的只读请求）
      const timeoutSec = resolveWaitTimeoutSeconds(flags);
      let requestId = optionalString(flags, 'request-id');
      if (requestId !== undefined) {
        requestId = requestId.trim();
        if (!requestId) requestId = undefined;
      }
      if (requestId !== undefined
        && (!/^[A-Za-z0-9._:-]{1,128}$/.test(requestId) || requestId === '.' || requestId === '..')) {
        throw createCliError('--request-id 非法：仅允许字母数字与 . _ : -，长度 1~128，且不能是 . 或 ..');
      }
      if (requestId === undefined) {
        const sessionResult = await request({ ...common, method: 'GET', path: `/sessions/${id}` });
        const pending = Array.isArray(sessionResult?.data?.pendingQuestions)
          ? sessionResult.data.pendingQuestions
          : [];
        if (pending.length === 0) {
          throw createCliError('当前没有待回答问题');
        }
        if (pending.length > 1) {
          throw createCliError(
            `当前有 ${pending.length} 个待回答问题，请用 --request-id 指定（可先运行 mao session get --id ${id} 查看）`,
          );
        }
        const only = pending[0]?.requestId;
        if (typeof only !== 'string' || only.trim() === '') {
          throw createCliError('待回答问题缺少有效 requestId');
        }
        requestId = only;
      }
      const result = await request({
        ...common,
        method: 'POST',
        path: `/sessions/${id}/questions/${encodeURIComponent(requestId)}/answer`,
        body: { answers },
      });
      const accepted = result?.data ?? { requestId, answered: true };
      if (!wait) {
        outputResult(result, globals);
        return;
      }
      await waitForSession({
        common,
        sessionId: id,
        accepted,
        globals,
        timeoutSec,
        pollIntervalMs,
      });
      return;
    }
    default:
      throw createCliError(`未知 session 子命令: ${subcommand}\n${HELP}`);
  }
}

module.exports = {
  handle,
  HELP,
  readAgentCliDeviceId,
  extractLastAssistantText,
  classifySessionForWait,
  waitForSession,
  WAIT_DEFAULT_TIMEOUT_SEC,
};
