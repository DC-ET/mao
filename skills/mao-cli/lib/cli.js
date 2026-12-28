'use strict';

const path = require('node:path');
const { parseArgs, extractGlobalOptions, createCliError, hasHelp } = require('./args');

const auth = require('./commands/auth');
const agent = require('./commands/agent');
const model = require('./commands/model');
const session = require('./commands/session');
const device = require('./commands/device');
const adminSession = require('./commands/admin-session');
const skill = require('./commands/skill');
const skillDocs = require('./commands/skill-docs');
const command = require('./commands/command');
const file = require('./commands/file');
const oss = require('./commands/oss');
const pref = require('./commands/pref');
const git = require('./commands/git');
const env = require('./commands/env');
const tool = require('./commands/tool');
const todo = require('./commands/todo');
const scheduledTask = require('./commands/scheduled-task');
const weixin = require('./commands/weixin');
const user = require('./commands/user');
const role = require('./commands/role');
const runtime = require('./commands/runtime');
const analytics = require('./commands/analytics');
const audit = require('./commands/audit');
const llmCall = require('./commands/llm-call');
const settings = require('./commands/settings');
const systemCommand = require('./commands/system-command');
const mcp = require('./commands/mcp');
const open = require('./commands/open');
const budget = require('./commands/budget');
const httpTool = require('./commands/http-tool');
const signalWatcher = require('./commands/signal-watcher');
const agentReport = require('./commands/agent-report');
const approvalRule = require('./commands/approval-rule');
const release = require('./commands/release');

const GLOBAL_HELP = `mao-cli — Mao 用户端与管理后台统一 CLI

用法:
  mao <模块> <子命令> [选项]

全局选项:
  --base-url <url>     站点地址（优先于 MAO_BASE_URL；接受站点根 /api /api/v1；未设置时命令会报错要求先设置）
  --token <jwt>        覆盖本地缓存的 accessToken
  --json               机器可读 JSON 输出
  --raw                输出完整 Result（含 code/message/data）
  --timeout-ms <n>     请求超时毫秒，默认 30000
  -h, --help           显示帮助

用户端模块:
  auth            登录 / 刷新 / 登出 / 当前用户 / 飞书登录
  agent           Agent CRUD 与经验管理
  model           模型查询与管理端配置
  session         当前用户会话元数据、发送消息与提问回答
  device          本人本地设备清单、重命名与工作区查询
  todo            会话待办
  skill           个人技能与同步包
  quick-command   快捷指令聚合列表
  command         个人指令 CRUD
  file            附件与工作区文件
  oss             对象存储上传票据
  upload-config   上传配置
  pref            偏好（任务面板/任务通知/推送场景/微信语音回复）
  scheduled-task  定时任务列表、详情、创建、更新、预览、删除
  open            开放接口：API Token / 入站 Webhook 触发器 / 出站订阅 CRUD，以及以 mao_ Token 触发运行
  signal-watcher  信号哨兵：探测外部接口、变化触发 Agent（本人 CRUD / 启停 / 轮询记录 / 试运行；admin-list 为只读清单，需 signal:read）
  approval-rule   工具审批「总是允许」规则：本人增删改查 / 启停 / 会话级提升（admin-list 只读，需 approval-rule:read）
  weixin          微信 Bot 绑定与二维码状态
  git             Git 凭证
  env             三级 Shell 环境变量：用户 / 工作区（本人），系统全局与他人只读（管理员）
  tool            内置工具查询
  mcp             MCP 偏好与用户级 / 全局服务器

管理端模块:
  user            用户管理
  role            角色与权限
  permission      权限点列表
  skill-docs      全局 Skill 文档；assign 写入指定用户的个人技能
  admin-session   管理端会话检索与失败会话恢复
  runtime         运行监控（会话列表 / 主机快照）
  analytics       分析汇总 / 分维度
  llm-call        LLM 调用流水
  audit           审计日志
  settings        系统设置
  system-command  指令管理：系统指令 CRUD、跨用户个人指令，以及提升为系统指令（管理员）
  budget          用量预算：全局 / 用户 / Agent 月度预算的增改删查
  http-tool       自定义 HTTP 工具：管理员配置（清单 / 新建 / 编辑 / 启停 / 删除 / 试运行）与调用统计（需 http_tool:read / http_tool:write）
  agent-report    Agent 静默问题上报：管理端列表 / 详情 / 状态处置（需 agent-report:read / agent-report:write）
  release         客户端发布：列出 / 上传 / 删除 releases 目录中的安装包与更新清单（需 release:write）

环境变量:
  MAO_BASE_URL         站点地址，如 https://mao.example.com；未设置时命令会报错要求先设置（云端 shell 由后端注入）
  MAO_USER_BASE_URL / MAO_ADMIN_BASE_URL   兼容旧名
  MAO_TOKEN
  MAO_REFRESH_TOKEN

Token 缓存: ~/.mao/auth.json

明确不支持:
  消息队列写操作、WebSocket Agent 运行（交互式流式对话请用 mao-agent；session send/answer 支持异步发送与提问回答）

兼容别名:
  mao-user / mao-user-cli / mao-admin / mao-admin-cli 指向同一二进制。
  以 mao-admin 调用时，session → admin-session、skill → skill-docs。

注意:
  model create/update 的 --base-url 表示「模型服务商 API 地址」。
  此时请用环境变量 MAO_BASE_URL 指定服务端地址，避免与全局 --base-url 冲突。

示例:
  mao auth login --username demo --password '***'
  mao session create --agent-id 1 --execution-mode LOCAL --workspace /tmp/ws
  mao user list --page 1 --size 20
`;

const MODULES = {
  auth,
  agent,
  model,
  session,
  device,
  'admin-session': adminSession,
  todo,
  skill,
  'skill-docs': skillDocs,
  'quick-command': {
    handle(ctx) {
      return command.handleQuickCommand(ctx);
    },
  },
  command,
  file,
  oss: {
    handle(ctx) {
      return oss.handleOss(ctx);
    },
  },
  'upload-config': {
    handle(ctx) {
      return oss.handleUploadConfig(ctx);
    },
  },
  pref,
  'scheduled-task': scheduledTask,
  open,
  weixin,
  git,
  env,
  tool,
  user,
  role,
  permission: {
    help() {
      return role.helpPermission();
    },
    run(runCtx, subcommand, rest, flags) {
      return role.runPermission(runCtx, subcommand, rest, flags);
    },
  },
  runtime,
  analytics,
  'llm-call': llmCall,
  audit,
  settings,
  'system-command': systemCommand,
  mcp,
  budget,
  'http-tool': httpTool,
  'signal-watcher': signalWatcher,
  'agent-report': agentReport,
  'approval-rule': approvalRule,
  release,
};

const ADMIN_COMPAT = {
  session: 'admin-session',
  skill: 'skill-docs',
};

function invokedName() {
  return path.basename(process.argv[1] || '').replace(/\.js$/, '');
}

function invokedAsAdmin() {
  const name = invokedName();
  return name === 'mao-admin' || name === 'mao-admin-cli';
}

async function dispatch(mod, ctx) {
  if (typeof mod.handle === 'function') {
    return mod.handle(ctx);
  }
  if (typeof mod.run === 'function') {
    const runCtx = {
      baseUrl: ctx.globals.baseUrl,
      token: ctx.globals.token,
      timeoutMs: ctx.globals.timeoutMs,
      raw: ctx.globals.raw,
    };
    return mod.run(runCtx, ctx.subcommand, ctx.rest, ctx.flags);
  }
  if (hasHelp(ctx.flags) && typeof mod.help === 'function') {
    process.stdout.write(mod.help() + '\n');
    return;
  }
  throw createCliError(`模块未实现: ${ctx.moduleName}`);
}

async function run(argv) {
  const { positionals, flags, repeated } = parseArgs(argv);

  if (positionals.length === 0 || (hasHelp(flags) && positionals.length === 0)) {
    process.stdout.write(GLOBAL_HELP);
    return;
  }

  let [moduleName, subcommand, ...rest] = positionals;
  if (moduleName === 'help') {
    process.stdout.write(GLOBAL_HELP);
    return;
  }

  if (invokedAsAdmin() && ADMIN_COMPAT[moduleName]) {
    moduleName = ADMIN_COMPAT[moduleName];
  }

  const mod = MODULES[moduleName];
  if (!mod) {
    throw createCliError(`未知模块: ${moduleName}\n\n${GLOBAL_HELP}`);
  }

  const reserveBaseUrl =
    moduleName === 'model' && (subcommand === 'create' || subcommand === 'update');
  const globals = extractGlobalOptions(flags, { reserveBaseUrl });
  const ctx = { moduleName, subcommand, rest, flags, repeated, globals, positionals };
  await dispatch(mod, ctx);
}

module.exports = { run, GLOBAL_HELP };
