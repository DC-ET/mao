import { validateCompanySsoConfig, type CompanySsoConfig } from '../auth/company-sso.config.js';
import { ECP_CONFIG_KEY, parseEcpConfig, type EcpConfig } from '../auth/ecp.config.js';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { hasText } from '../common/case.js';
import { cidrOverlapsHardDeniedNet, isValidCidr, parseCidrList } from '../common/ssrf.js';
import { normalizeCloudApprovalPolicyInput, parseCloudApprovalPolicy } from '../harness/cloud-approval/cloud-approval-policy.js';
import {
  CONTAINER_EXTRA_HOSTS_KEY, CONTAINER_INHERIT_HOST_HOSTS_KEY, parseExtraHostsValue,
} from '../common/container-hosts.js';
import {
  CONTAINER_AUTO_UPGRADE_SETTING_KEY, isContainerAutoUpgradeValueValid,
} from '../common/container-auto-upgrade.js';
import { decryptAesGcm, encryptAesGcmNonNull } from '../crypto/aes-gcm.js';
import {
  SESSION_SEARCH_LIMIT_RULES,
  resolveSessionSearchLimits,
  sessionSearchLimitFieldByKey,
  validateSessionSearchLimitValue,
  type SessionSearchRuntimeLimits,
} from '../session/message-search.js';
import type {
  AgentLookup, AgentRuntimeSettings, BrowserReplayArchiveConfig, BrowserReplayArchiveProvider, CosSettings, DingtalkOauthSettings, EmailSmtpSettings, FeishuOAuthSettings, HarnessTuningSettings, LdapSettings, ModelLookup,
  NotificationTuningSettings, ObsSettings, OssSettings, SettingsRuntimeConfig, SystemSetting, SystemSettingRepository,
  TavilySettings, TerminalSettings, TinyFishSettings, UploadSettings, WebSearchConfig, WebSearchProvider,
} from './types.js';
import { errorText } from '../common/errors.js';

export const COMPANY_SSO_CONFIG_KEY = 'auth.companySso.config';

export const WEIXIN_AGENT_ID_KEY = 'weixin.agentId';
/** 管理后台浮窗助手 Agent（V156）；留空回落系统默认 Agent，解析见 embed/embed.routes.ts resolveEmbedAgentId。 */
export const EMBED_AGENT_ID_KEY = 'embed.agentId';
/** 三级环境变量注入总开关（V158，默认开启；关闭后三层变量全部不注入）。 */
export const SHELL_ENV_VARS_ENABLED_KEY = 'shell.envVars.enabled';
/** Agent 问题上报（report_issue）全局开关键（2026-11-27）：缺省/非 false 一律开启。 */
export const AGENT_REPORT_ENABLED_KEY = 'agentReport.enabled';
/** 执行进展播报（静默轮旁路摘要）总开关（2026-11-30）：缺省/非 false 一律开启。 */
export const PROGRESS_NOTE_ENABLED_KEY = 'harness.progressNote.enabled';
/** 连续静默轮阈值（2026-11-30，默认 15；读取侧 clamp [3,100]）。 */
export const PROGRESS_NOTE_SILENT_ROUNDS_KEY = 'harness.progressNote.silentRounds';
/** 两次播报的最小间隔轮数（2026-11-30，默认 5；读取侧 clamp [1,50]）。 */
export const PROGRESS_NOTE_COOLDOWN_ROUNDS_KEY = 'harness.progressNote.cooldownRounds';
/** 单次执行播报条数上限（2026-11-30，默认 20；读取侧 clamp [1,100]）。 */
export const PROGRESS_NOTE_MAX_PER_EXECUTION_KEY = 'harness.progressNote.maxPerExecution';
/** MCP 工具加载模式全局默认（V159）：working_set=工作集（默认） | full=全量注入。 */
export const MCP_LOAD_MODE_KEY = 'mcp.loadMode';
/** Git 凭据域策略（V187）：lenient=未配置允许域的 Agent 不限制（默认）；strict=不注入任何 Git 凭据。 */
export const GIT_SCOPE_POLICY_KEY = 'gitToken.scopePolicy';
/** 自定义 HTTP 工具内网放行清单（V163，CIDR JSON 数组）：环回与云元数据永拒，默认空数组=一律按私网拒绝。 */
export const HTTP_TOOL_PRIVATE_ALLOWLIST_KEY = 'tools.http.privateAllowlist';
export const WEIXIN_MODEL_ID_KEY = 'weixin.modelId';
/** 用户级 Agent 模型偏好总开关（V231）：缺省/true/1 开启，false/0 关闭。 */
export const USER_MODEL_PREFERENCE_ENABLED_KEY = 'userModelPreference.enabled';
export const SESSION_TITLE_MODEL_ID_KEY = 'session.titleModelId';
export const GIT_COMMIT_MESSAGE_MODEL_ID_KEY = 'git.commitMessageModelId';
export const APPROVAL_MODEL_ID_KEY = 'approval.modelId';
export const MEMORY_EXTRACTION_MODEL_ID_KEY = 'memory.extractionModelId';
/** 哨兵轮询记录保留天数（V148，默认 90）。 */
export const SIGNAL_CHECK_RETENTION_DAYS_KEY = 'signal.checkRetentionDays';
/** 浏览器直播录制开关（V202，默认关）：开=sidecar 采集侧把每场直播帧序列落盘为回放。 */
export const BROWSER_LIVE_RECORD_ENABLED_KEY = 'browserLive.recordEnabled';
/** 浏览器直播回放本地保留天数（V202，默认 7；0=不按天清理本地，也不自动归档）。 */
export const BROWSER_REPLAY_TTL_DAYS_KEY = 'harness.cleanup.browserReplayTtlDays';
/** 浏览器回放归档开关（默认关；TTL 到期先归档成功再删本地）。 */
export const BROWSER_REPLAY_ARCHIVE_ENABLED_KEY = 'browserReplay.archive.enabled';
/** 浏览器回放归档 provider：oss / cos / obs。 */
export const BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY = 'browserReplay.archive.provider';
/** 浏览器回放归档 bucket 覆盖；空=复用 provider bucket。 */
export const BROWSER_REPLAY_ARCHIVE_BUCKET_KEY = 'browserReplay.archive.bucket';
/** 浏览器回放归档额外保留天数（默认 90，范围 1-365）。 */
export const BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY = 'browserReplay.archive.extraRetentionDays';
export const BROWSER_REPLAY_ARCHIVE_KEYS: readonly string[] = [
  BROWSER_REPLAY_ARCHIVE_ENABLED_KEY,
  BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY,
  BROWSER_REPLAY_ARCHIVE_BUCKET_KEY,
  BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY,
];

/** shell 输出与网页全文缓存保留天数（V202 后台化存量 env 口径，默认 7；0=不清理）。 */
export const SHELL_OUTPUT_MAX_AGE_DAYS_KEY = 'harness.cleanup.shellOutputMaxAgeDays';
export const COMPACTION_MODEL_ID_KEY = 'compaction.modelId';
/** 前置决策模型（decision 类型，模型管理维护）；留空 = 关闭前置决策。 */
export const APPROVAL_DECISION_MODEL_ID_KEY = 'approval.decisionModelId';
/** 云端任务智能审批策略单键 JSON（V239）：enabled/decisionModelId/threshold/两段规则。 */
export const CLOUD_APPROVAL_POLICY_KEY = 'cloudApproval.policy';

  /** 桌面端账号密码登录（含 LDAP）。缺省视为开启。管理后台登录不看这个开关。 */
export const PASSWORD_LOGIN_ENABLED_KEY = 'auth.password.enabled';
export const LDAP_ENABLED_KEY = 'auth.ldap.enabled';
export const LDAP_URL_KEY = 'auth.ldap.url';
export const LDAP_BASE_DN_KEY = 'auth.ldap.baseDn';
export const LDAP_USER_DN_KEY = 'auth.ldap.userDn';
export const LDAP_PASSWORD_KEY = 'auth.ldap.password';
export const LDAP_USER_SEARCH_BASE_KEY = 'auth.ldap.userSearchBase';
export const FEISHU_ENABLED_KEY = 'auth.feishu.enabled';
export const FEISHU_APP_ID_KEY = 'auth.feishu.appId';
export const FEISHU_APP_SECRET_KEY = 'auth.feishu.appSecret';
export const FEISHU_REDIRECT_URI_KEY = 'auth.feishu.redirectUri';
/** 钉钉 OAuth 登录（V191）：绑定用登录应用，须与机器人同一企业。 */
export const DINGTALK_OAUTH_CLIENT_ID_KEY = 'dingtalk.oauth.clientId';
export const DINGTALK_OAUTH_CLIENT_SECRET_KEY = 'dingtalk.oauth.clientSecret';
export const DINGTALK_OAUTH_REDIRECT_URI_KEY = 'dingtalk.oauth.redirectUri';
export const UPLOAD_STORAGE_MODE_KEY = 'upload.storageMode';
export const UPLOAD_BASE_URL_KEY = 'upload.baseUrl';
/** 站点根 URL（V170）：IM 卡片「会话详情」等网页深链的 origin 来源。留空回落 upload.baseUrl。 */
export const SITE_BASE_URL_KEY = 'site.baseUrl';
export const FILE_MAX_SIZE_MB_KEY = 'file.maxSizeMb';
export const TAVILY_API_KEY_KEY = 'tools.tavilyApiKey';
export const TINYFISH_API_KEY_KEY = 'tools.tinyfishApiKey';
export const WEB_SEARCH_PROVIDER_KEY = 'tools.webSearchProvider';
export const OSS_REGION_KEY = 'oss.region';
export const OSS_ACCESS_KEY_ID_KEY = 'oss.accessKeyId';
export const OSS_ACCESS_KEY_SECRET_KEY = 'oss.accessKeySecret';
export const OSS_BUCKET_KEY = 'oss.bucket';
/** 腾讯云 COS（V201 多云对象存储）：bucket 含 APPID 后缀。 */
export const COS_REGION_KEY = 'cos.region';
export const COS_SECRET_ID_KEY = 'cos.secretId';
export const COS_SECRET_KEY_KEY = 'cos.secretKey';
export const COS_BUCKET_KEY = 'cos.bucket';
/** 华为云 OBS：endpoint 形如 obs.cn-north-4.myhuaweicloud.com。 */
export const OBS_ENDPOINT_KEY = 'obs.endpoint';
export const OBS_ACCESS_KEY_ID_KEY = 'obs.accessKeyId';
export const OBS_ACCESS_KEY_SECRET_KEY = 'obs.accessKeySecret';
export const OBS_BUCKET_KEY = 'obs.bucket';

/** 归档复用的三组 provider 设置键；batch 开启归档时也要合并本次待写的凭证。 */
const ARCHIVE_PROVIDER_SETTING_KEYS = {
  oss: {
    region: OSS_REGION_KEY,
    accessKeyId: OSS_ACCESS_KEY_ID_KEY,
    accessKeySecret: OSS_ACCESS_KEY_SECRET_KEY,
    bucket: OSS_BUCKET_KEY,
  },
  cos: {
    region: COS_REGION_KEY,
    secretId: COS_SECRET_ID_KEY,
    secretKey: COS_SECRET_KEY_KEY,
    bucket: COS_BUCKET_KEY,
  },
  obs: {
    endpoint: OBS_ENDPOINT_KEY,
    accessKeyId: OBS_ACCESS_KEY_ID_KEY,
    accessKeySecret: OBS_ACCESS_KEY_SECRET_KEY,
    bucket: OBS_BUCKET_KEY,
  },
} as const;

export const AGENT_THREAD_POOL_SIZE_KEY = 'agent.threadPoolSize';
export const AGENT_THREAD_POOL_MAX_KEY = 'agent.threadPoolMax';
export const AGENT_THREAD_POOL_QUEUE_KEY = 'agent.threadPoolQueue';
export const WS_IDLE_TIMEOUT_MS_KEY = 'ws.idleTimeoutMs';
export const NOTIFY_WORKER_DELAY_MS_KEY = 'notify.workerDelayMs';
export const NOTIFY_BATCH_SIZE_KEY = 'notify.batchSize';
export const NOTIFY_MAX_ATTEMPTS_KEY = 'notify.maxAttempts';
/** 邮件通知渠道（V162）：7 个设置行，密码行 is_secret=1。缺行/未启用 = 邮件渠道不可用。 */
export const NOTIFY_EMAIL_ENABLED_KEY = 'notify.email.enabled';
export const NOTIFY_EMAIL_SMTP_HOST_KEY = 'notify.email.smtpHost';
export const NOTIFY_EMAIL_SMTP_PORT_KEY = 'notify.email.smtpPort';
export const NOTIFY_EMAIL_SMTP_SECURE_KEY = 'notify.email.smtpSecure';
export const NOTIFY_EMAIL_SMTP_USER_KEY = 'notify.email.smtpUser';
export const NOTIFY_EMAIL_SMTP_PASSWORD_KEY = 'notify.email.smtpPassword';
export const NOTIFY_EMAIL_FROM_ADDR_KEY = 'notify.email.fromAddr';
/** 邮件 SMTP 全部设置 key：保存时的跨字段校验（enabled 时 host/port/fromAddr 必填）按组整体判定。 */
export const NOTIFY_EMAIL_KEYS: readonly string[] = [
  NOTIFY_EMAIL_ENABLED_KEY, NOTIFY_EMAIL_SMTP_HOST_KEY, NOTIFY_EMAIL_SMTP_PORT_KEY,
  NOTIFY_EMAIL_SMTP_SECURE_KEY, NOTIFY_EMAIL_SMTP_USER_KEY, NOTIFY_EMAIL_SMTP_PASSWORD_KEY,
  NOTIFY_EMAIL_FROM_ADDR_KEY,
];

export const SHARE_TOKEN_LINKS_ENABLED_KEY = 'share.tokenLinksEnabled';

/** 管理后台侧边菜单隐藏列表（JSON 数组，元素为菜单路由路径）。缺行 / 空值 / 解析失败 = 全部显示。 */
export const ADMIN_MENU_HIDDEN_KEY = 'admin.menu.hidden';
/** 隐藏列表长度上限，防异常大值。 */
const ADMIN_MENU_HIDDEN_MAX = 64;

const HARNESS_COMPACTION_ENABLED_KEY = 'harness.compaction.enabled';
const HARNESS_COMPACTION_CONTEXT_WINDOW_TOKENS_KEY = 'harness.compaction.contextWindowTokens';
const HARNESS_COMPACTION_TRIGGER_RATIO_KEY = 'harness.compaction.triggerRatio';
const HARNESS_COMPACTION_TRIGGER_PAYLOAD_BYTES_KEY = 'harness.compaction.triggerPayloadBytes';
const HARNESS_COMPACTION_MAX_SUMMARY_TOKENS_KEY = 'harness.compaction.maxSummaryTokens';
const HARNESS_COMPACTION_LOOP_MIDWAY_KEY = 'harness.compaction.loopMidwayCompact';
const HARNESS_LLM_RATE_LIMIT_MAX_RETRIES_KEY = 'harness.llm.rateLimitMaxRetries';
const HARNESS_LLM_RATE_LIMIT_RETRY_DELAY_SECONDS_KEY = 'harness.llm.rateLimitRetryDelaySeconds';
const HARNESS_LLM_RATE_LIMIT_MAX_RETRY_DELAY_SECONDS_KEY = 'harness.llm.rateLimitMaxRetryDelaySeconds';
const HARNESS_LLM_CALL_TIMEOUT_SECONDS_KEY = 'harness.llm.callTimeoutSeconds';
const HARNESS_LLM_HTTP_CALL_TIMEOUT_SECONDS_KEY = 'harness.llm.httpCallTimeoutSeconds';
const HARNESS_LLM_STREAM_IDLE_TIMEOUT_SECONDS_KEY = 'harness.llm.streamIdleTimeoutSeconds';
const HARNESS_LLM_ANTHROPIC_AUTO_CACHE_KEY = 'harness.llm.anthropicAutoCache';
const HARNESS_LLM_ANTHROPIC_CACHE_TTL_KEY = 'harness.llm.anthropicCacheTtl';
const HARNESS_WEB_PAGE_CONNECT_TIMEOUT_KEY = 'harness.webPage.connectTimeout';
const HARNESS_WEB_PAGE_READ_TIMEOUT_KEY = 'harness.webPage.readTimeout';
const HARNESS_WEB_PAGE_MAX_RAW_BYTES_KEY = 'harness.webPage.maxRawBytes';
const HARNESS_WEB_PAGE_MAX_OUTPUT_LENGTH_KEY = 'harness.webPage.maxOutputLength';
const HARNESS_WEB_PAGE_USER_AGENT_KEY = 'harness.webPage.userAgent';
const HARNESS_SHELL_MAX_SESSIONS_KEY = 'harness.shell.maxSessionsPerConversation';
const HARNESS_SHELL_IDLE_TIMEOUT_MINUTES_KEY = 'harness.shell.sessionIdleTimeoutMinutes';
const HARNESS_SHELL_MAX_LIFETIME_HOURS_KEY = 'harness.shell.sessionMaxLifetimeHours';

const HARNESS_INT_KEYS = new Set([
  HARNESS_COMPACTION_CONTEXT_WINDOW_TOKENS_KEY, HARNESS_COMPACTION_MAX_SUMMARY_TOKENS_KEY,
  HARNESS_LLM_RATE_LIMIT_MAX_RETRIES_KEY, HARNESS_LLM_RATE_LIMIT_RETRY_DELAY_SECONDS_KEY,
  HARNESS_LLM_RATE_LIMIT_MAX_RETRY_DELAY_SECONDS_KEY, HARNESS_LLM_CALL_TIMEOUT_SECONDS_KEY,
  HARNESS_LLM_HTTP_CALL_TIMEOUT_SECONDS_KEY, HARNESS_LLM_STREAM_IDLE_TIMEOUT_SECONDS_KEY,
  HARNESS_WEB_PAGE_CONNECT_TIMEOUT_KEY, HARNESS_WEB_PAGE_READ_TIMEOUT_KEY,
  HARNESS_WEB_PAGE_MAX_RAW_BYTES_KEY, HARNESS_WEB_PAGE_MAX_OUTPUT_LENGTH_KEY,
  HARNESS_SHELL_MAX_SESSIONS_KEY, HARNESS_SHELL_IDLE_TIMEOUT_MINUTES_KEY,
  HARNESS_SHELL_MAX_LIFETIME_HOURS_KEY,
  PROGRESS_NOTE_SILENT_ROUNDS_KEY, PROGRESS_NOTE_COOLDOWN_ROUNDS_KEY, PROGRESS_NOTE_MAX_PER_EXECUTION_KEY,
]);
const HARNESS_BOOL_KEYS = new Set([HARNESS_COMPACTION_ENABLED_KEY, HARNESS_COMPACTION_LOOP_MIDWAY_KEY, HARNESS_LLM_ANTHROPIC_AUTO_CACHE_KEY]);

const TERMINAL_MAX_SESSIONS_PER_TASK_KEY = 'terminal.maxSessionsPerTask';
const TERMINAL_MAX_SESSIONS_GLOBAL_KEY = 'terminal.maxSessionsGlobal';
const TERMINAL_IDLE_TIMEOUT_MINUTES_KEY = 'terminal.idleTimeoutMinutes';
const TERMINAL_MAX_LIFETIME_HOURS_KEY = 'terminal.maxLifetimeHours';
const TERMINAL_OUTPUT_BUFFER_BYTES_KEY = 'terminal.outputBufferBytes';

const TERMINAL_INT_KEYS = new Set([
  TERMINAL_MAX_SESSIONS_PER_TASK_KEY, TERMINAL_MAX_SESSIONS_GLOBAL_KEY,
  TERMINAL_IDLE_TIMEOUT_MINUTES_KEY, TERMINAL_MAX_LIFETIME_HOURS_KEY,
  TERMINAL_OUTPUT_BUFFER_BYTES_KEY,
]);

/** 掩码回显占位符：secret 行已设置时返回该值。 */
export const SECRET_MASK = '******';

const DEFAULT_LDAP_USER_SEARCH_BASE = 'ou=users';
const DEFAULT_FEISHU_REDIRECT_URI = 'http://localhost:9080/api/v1/auth/feishu/callback';
const DEFAULT_UPLOAD_STORAGE_MODE = 'local';
const DEFAULT_FILE_MAX_SIZE_MB = 1024;
const DEFAULT_TAVILY_BASE_URL = 'https://api.tavily.com';
const DEFAULT_TAVILY_CONNECT_TIMEOUT = 10000;
const DEFAULT_TAVILY_READ_TIMEOUT = 30000;
const DEFAULT_TAVILY_MAX_RESULTS = 5;
const DEFAULT_TINYFISH_BASE_URL = 'https://api.search.tinyfish.ai';
const DEFAULT_TINYFISH_CONNECT_TIMEOUT = 10000;
const DEFAULT_TINYFISH_READ_TIMEOUT = 30000;
const DEFAULT_WEB_SEARCH_PROVIDER: WebSearchProvider = 'tavily';
const DEFAULT_AGENT_THREAD_POOL_SIZE = 20;
const DEFAULT_AGENT_THREAD_POOL_MAX = 100;
const DEFAULT_AGENT_THREAD_POOL_QUEUE = 200;
/** 执行进展播报三项运行时可调参数的默认值（2026-11-30，技术方案 §3.4）。 */
const DEFAULT_PROGRESS_NOTE_SILENT_ROUNDS = 15;
const DEFAULT_PROGRESS_NOTE_COOLDOWN_ROUNDS = 5;
const DEFAULT_PROGRESS_NOTE_MAX_PER_EXECUTION = 20;
/** 浏览器回放归档额外保留天数默认值（技术方案 2026-11-30 §3.1）。 */
const DEFAULT_BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS = 90;

/**
 * 执行进展播报运行时可调参数快照（2026-11-30，技术方案 §3.4）。
 * 结构与 harness 侧 `ProgressNoteConfig` 一致（structural typing，两端不互相 import）；
 * enabled 由 `loadProgressNoteConfig` 收敛为「返回 null = 关闭」，不进本结构。
 */
export interface ProgressNoteSettings {
  silentRounds: number;
  cooldownRounds: number;
  maxPerExecution: number;
}
const DEFAULT_WS_IDLE_TIMEOUT_MS = 90000;
const DEFAULT_NOTIFY_WORKER_DELAY_MS = 30000;
const DEFAULT_NOTIFY_BATCH_SIZE = 100;
const DEFAULT_NOTIFY_MAX_ATTEMPTS = 4;
const DEFAULT_NOTIFY_EMAIL_SMTP_PORT = 465;
/** 邮箱格式：与 user.service.ts / 桌面 ProfileView 校验口径一致（不同模块各自持有，避免跨域依赖）。 */
const EMAIL_PATTERN = /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/;
const DEFAULT_HARNESS_WEB_PAGE_USER_AGENT = 'Mozilla/5.0 (compatible; AgentWorkbench/1.0)';

export class SystemSettingService {
  static readonly WEIXIN_AGENT_ID_KEY = WEIXIN_AGENT_ID_KEY;
  static readonly EMBED_AGENT_ID_KEY = EMBED_AGENT_ID_KEY;
  static readonly MCP_LOAD_MODE_KEY = MCP_LOAD_MODE_KEY;
  static readonly WEIXIN_MODEL_ID_KEY = WEIXIN_MODEL_ID_KEY;
  static readonly SESSION_TITLE_MODEL_ID_KEY = SESSION_TITLE_MODEL_ID_KEY;
  static readonly GIT_COMMIT_MESSAGE_MODEL_ID_KEY = GIT_COMMIT_MESSAGE_MODEL_ID_KEY;
  static readonly MEMORY_EXTRACTION_MODEL_ID_KEY = MEMORY_EXTRACTION_MODEL_ID_KEY;
  static readonly BROWSER_REPLAY_ARCHIVE_ENABLED_KEY = BROWSER_REPLAY_ARCHIVE_ENABLED_KEY;
  static readonly BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY = BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY;
  static readonly BROWSER_REPLAY_ARCHIVE_BUCKET_KEY = BROWSER_REPLAY_ARCHIVE_BUCKET_KEY;
  static readonly BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY = BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY;

  constructor(
    private readonly settingRepo: SystemSettingRepository,
    private readonly agentLookup: AgentLookup,
    private readonly modelLookup: ModelLookup,
    private readonly runtime: SettingsRuntimeConfig,
    private readonly secretKey = '',
    /** 云端审批守卫端口（2026-12-16）：FORCE_ON 用户存在时禁止清空决策模型；未注入跳过。 */
    private readonly cloudApprovalForceOnCount?: (() => Promise<number>) | null,
  ) {}

  async list(category?: string | null): Promise<SystemSetting[]> {
    const settings = await this.settingRepo.list(category);
    this.applyRuntimeValues(settings);
    for (const setting of settings) {
      if (setting.isSecret === 1 && hasText(setting.value ?? '')) {
        setting.value = SECRET_MASK;
      }
    }
    return settings;
  }

  async getValue(key: string): Promise<string | null> {
    const setting = await this.settingRepo.findByKey(key);
    return setting != null ? (setting.value ?? null) : null;
  }

  /**
   * 环境变量注入总开关（技术方案 §5.1）。行缺失或值非 false/0 一律视为开启：
   * 新能力默认可用；紧急停用必须显式写 false（与 getBool 未设置返回 false 的语义不同）。
   */
  /**
   * 桌面端账号密码登录是否开放。行缺失或空值视为开启。
   * 显式 false / 0 才关闭；关闭后本地密码与 LDAP 不能走 POST /auth/login。管理后台不受影响。
   */
  async passwordLoginEnabled(): Promise<boolean> {
    const raw = (await this.getText(PASSWORD_LOGIN_ENABLED_KEY, 'true')).trim().toLowerCase();
    return raw !== 'false' && raw !== '0';
  }

  async shellEnvVarsEnabled(): Promise<boolean> {
    const raw = (await this.getText(SHELL_ENV_VARS_ENABLED_KEY)).trim().toLowerCase();
    return raw !== 'false' && raw !== '0';
  }

  /**
   * Agent 问题上报（report_issue）全局开关（技术方案 2026-11-27 §3.3）。
   * 行缺失或值非 false/0 一律视为开启：新能力默认可用；应急关停必须显式写 false。
   * 每次 buildContext 直读库（不缓存）：admin 改完下一轮会话即生效。
   */
  async agentReportEnabled(): Promise<boolean> {
    const raw = (await this.getText(AGENT_REPORT_ENABLED_KEY, 'true')).trim().toLowerCase();
    return raw !== 'false' && raw !== '0';
  }

  /**
   * 执行进展播报总开关（技术方案 2026-11-30 §3.4）。
   * 行缺失或值非 false/0 一律视为开启：新能力默认可用；应急关停必须显式写 false。
   * 每次 buildContext 直读库（不缓存）：admin 改完下一轮会话即生效。
   */
  async progressNoteEnabled(): Promise<boolean> {
    const raw = (await this.getText(PROGRESS_NOTE_ENABLED_KEY, 'true')).trim().toLowerCase();
    return raw !== 'false' && raw !== '0';
  }

  /** 连续静默轮阈值：非正整数/非法值回落 15，再 clamp [3, 100]（区间防呆在读取侧，settings 校验只管正整数）。 */
  async progressNoteSilentRounds(): Promise<number> {
    return clampRoundedInt(await this.getText(PROGRESS_NOTE_SILENT_ROUNDS_KEY, String(DEFAULT_PROGRESS_NOTE_SILENT_ROUNDS)), DEFAULT_PROGRESS_NOTE_SILENT_ROUNDS, 3, 100);
  }

  /** 两次播报最小间隔轮数：回落 5，clamp [1, 50]。 */
  async progressNoteCooldownRounds(): Promise<number> {
    return clampRoundedInt(await this.getText(PROGRESS_NOTE_COOLDOWN_ROUNDS_KEY, String(DEFAULT_PROGRESS_NOTE_COOLDOWN_ROUNDS)), DEFAULT_PROGRESS_NOTE_COOLDOWN_ROUNDS, 1, 50);
  }

  /** 单次执行播报条数上限：回落 20，clamp [1, 100]。 */
  async progressNoteMaxPerExecution(): Promise<number> {
    return clampRoundedInt(await this.getText(PROGRESS_NOTE_MAX_PER_EXECUTION_KEY, String(DEFAULT_PROGRESS_NOTE_MAX_PER_EXECUTION)), DEFAULT_PROGRESS_NOTE_MAX_PER_EXECUTION, 1, 100);
  }

  /**
   * 执行进展播报配置一次读齐（技术方案 2026-11-30 §3.4）：供 buildContext 快照进
   * context.progressNote——admin 改完下一轮会话生效，执行中不改（与 agentReportEnabled 同范式）。
   * 任一键读库失败 fail-open 回落默认值：播报是纯展示增益，一次读库抖动既不该打断会话，
   * 也不该让机制被误关停。全局开关关闭时返回 null（agent-loop 见 null 整体短路）。
   */
  async loadProgressNoteConfig(): Promise<ProgressNoteSettings | null> {
    let silentRounds = DEFAULT_PROGRESS_NOTE_SILENT_ROUNDS;
    let cooldownRounds = DEFAULT_PROGRESS_NOTE_COOLDOWN_ROUNDS;
    let maxPerExecution = DEFAULT_PROGRESS_NOTE_MAX_PER_EXECUTION;
    let enabled = true;
    try {
      enabled = await this.progressNoteEnabled();
      silentRounds = await this.progressNoteSilentRounds();
      cooldownRounds = await this.progressNoteCooldownRounds();
      maxPerExecution = await this.progressNoteMaxPerExecution();
    } catch (e) {
      console.warn(`progress-note settings read failed, fall back to defaults: ${errorText(e)}`);
    }
    return enabled ? { silentRounds, cooldownRounds, maxPerExecution } : null;
  }

  /**
   * Git 凭据域策略（V187，技术方案 2026-11-06）：
   * strict=未配置允许域的 Agent 不注入任何 Git 凭据（fail-closed）；其余/缺省一律 lenient（兼容存量）。
   */
  async getGitScopePolicy(): Promise<'lenient' | 'strict'> {
    const raw = (await this.getText(GIT_SCOPE_POLICY_KEY, 'lenient')).trim().toLowerCase();
    return raw === 'strict' ? 'strict' : 'lenient';
  }

  /**
   * 更新单个配置。secret 行语义：value=null 不修改；value='' 清空；其他值加密覆盖。
   * 普通行语义：value=null/'' 均存储为 ''。
   */
  async update(key: string, value: string | null | undefined): Promise<SystemSetting> {
    const setting = await this.settingRepo.findByKey(key);
    if (!setting) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '系统配置不存在');
    }
    if (setting.editable !== 1) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '该配置仅展示，不支持在后台修改');
    }
    const next = await this.resolveNextValue(setting, value);
    if (NOTIFY_EMAIL_KEYS.includes(key)) {
      await this.validateEmailSmtpGroup(new Map([[key, next]]));
    }
    if (this.isBrowserReplayArchiveGroupKey(key)) {
      await this.validateBrowserReplayArchiveGroup(new Map([[key, next]]));
    }
    if (next == null) {
      return this.masked(setting);
    }
    setting.value = next;
    await this.settingRepo.updateById(setting);
    return this.masked(setting);
  }

  /**
   * 批量更新：先对全部条目做存在性/可编辑性/取值校验，任一失败则整体失败；
   * 校验通过后在单事务内落库，中途失败整体回滚，避免半截配置。
   */
  async updateBatch(items: Array<{ key: string; value: string | null | undefined }>): Promise<SystemSetting[]> {
    const rows: Array<{ setting: SystemSetting; next: string | null }> = [];
    for (const item of items) {
      const setting = await this.settingRepo.findByKey(item.key);
      if (!setting) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, `系统配置不存在: ${item.key}`);
      }
      if (setting.editable !== 1) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, `该配置仅展示，不支持在后台修改: ${item.key}`);
      }
      rows.push({ setting, next: await this.resolveNextValue(setting, item.value) });
    }
    if (rows.some(({ setting }) => NOTIFY_EMAIL_KEYS.includes(setting.settingKey))) {
      await this.validateEmailSmtpGroup(new Map(rows.map(({ setting, next }) => [setting.settingKey, next])));
    }
    if (rows.some(({ setting }) => this.isBrowserReplayArchiveGroupKey(setting.settingKey))) {
      await this.validateBrowserReplayArchiveGroup(new Map(rows.map(({ setting, next }) => [setting.settingKey, next])));
    }
    return this.settingRepo.transaction(async (tx) => {
      const result: SystemSetting[] = [];
      for (const { setting, next } of rows) {
        if (next == null) {
          result.push(this.masked(setting));
          continue;
        }
        setting.value = next;
        await tx.updateById(setting);
        result.push(this.masked(setting));
      }
      return result;
    });
  }

  async getCompanySsoConfig(): Promise<CompanySsoConfig> {
    const setting = await this.settingRepo.findByKey(COMPANY_SSO_CONFIG_KEY);
    if (!setting) {
      return { enabled: false, allowedDomains: [], allowedOrigins: [], accessTtlSeconds: 1800, timeoutMs: 3000, requireHttps: true };
    }
    return this.parseCompanySsoConfig(setting.value);
  }

  async getEcpConfig(): Promise<EcpConfig> {
    const setting = await this.settingRepo.findByKey(ECP_CONFIG_KEY);
    if (!setting?.value) {
      return parseEcpConfig(null);
    }
    return this.parseEcpConfig(setting.value);
  }

  private parseEcpConfig(value: unknown): EcpConfig {
    try {
      if (typeof value !== 'string') throw new Error();
      return parseEcpConfig(value);
    } catch {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'ECP 配置必须是完整有效的 JSON：enabled、appCode、baseUrl、loginVariant、timeoutMs、desktopCallbackUrl、adminCallbackUrl、channelCallbackUrl、larkAppId');
    }
  }

  private parseCompanySsoConfig(value: unknown): CompanySsoConfig {
    try {
      if (typeof value !== 'string') throw new Error();
      const parsed: unknown = JSON.parse(value);
      const keys = ['enabled', 'allowedDomains', 'allowedOrigins', 'accessTtlSeconds', 'timeoutMs'];
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || Object.keys(parsed).length !== keys.length || !keys.every((key) => Object.hasOwn(parsed, key))) throw new Error();
      return validateCompanySsoConfig({ ...parsed, requireHttps: true } as CompanySsoConfig);
    } catch {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '公司 SSO 配置必须是完整有效的 JSON：enabled、allowedDomains、allowedOrigins、accessTtlSeconds（60-3600）、timeoutMs（1-30000），Origin 支持精确 HTTP/HTTPS（含 localhost、IP 与非默认端口）、https://*.example.com（仅 HTTPS，可带端口）或全来源 *');
    }
  }

  async getLdapConfig(): Promise<LdapSettings> {
    const [enabled, url, baseDn, userDn, password, userSearchBase] = await Promise.all([
      this.getBool(LDAP_ENABLED_KEY),
      this.getText(LDAP_URL_KEY),
      this.getText(LDAP_BASE_DN_KEY),
      this.getText(LDAP_USER_DN_KEY),
      this.getSecret(LDAP_PASSWORD_KEY),
      this.getText(LDAP_USER_SEARCH_BASE_KEY, DEFAULT_LDAP_USER_SEARCH_BASE),
    ]);
    return { enabled, url, baseDn, userDn, password, userSearchBase };
  }

  async getFeishuOAuthConfig(): Promise<FeishuOAuthSettings> {
    const [enabled, appId, appSecret, redirectUri] = await Promise.all([
      this.getBool(FEISHU_ENABLED_KEY),
      this.getText(FEISHU_APP_ID_KEY),
      this.getSecret(FEISHU_APP_SECRET_KEY),
      this.getText(FEISHU_REDIRECT_URI_KEY, DEFAULT_FEISHU_REDIRECT_URI),
    ]);
    return { enabled, appId, appSecret, redirectUri };
  }

  /**
   * 钉钉 OAuth 登录配置（V191）：每次调用实时读库，保存后即时生效（不入缓存）。
   * 缺行回落空串，由 oauthConfigured 判定「未配置」。
   */
  async getDingtalkOauthConfig(): Promise<DingtalkOauthSettings> {
    const [clientId, clientSecret, redirectUri] = await Promise.all([
      this.getText(DINGTALK_OAUTH_CLIENT_ID_KEY),
      this.getSecret(DINGTALK_OAUTH_CLIENT_SECRET_KEY),
      this.getText(DINGTALK_OAUTH_REDIRECT_URI_KEY),
    ]);
    return { clientId, clientSecret, redirectUri };
  }

  async getUploadConfig(): Promise<UploadSettings> {
    const [storageModeRaw, baseUrl, maxSizeRaw] = await Promise.all([
      this.getText(UPLOAD_STORAGE_MODE_KEY, DEFAULT_UPLOAD_STORAGE_MODE),
      this.getText(UPLOAD_BASE_URL_KEY),
      this.getText(FILE_MAX_SIZE_MB_KEY),
    ]);
    const maxSizeMb = parsePositiveInt(maxSizeRaw) ?? DEFAULT_FILE_MAX_SIZE_MB;
    // 只认对象存储三值，其余（含 local/未设置/乱值）一律回落本地磁盘
    const storageMode = storageModeRaw === 'oss' || storageModeRaw === 'cos' || storageModeRaw === 'obs'
      ? storageModeRaw
      : 'local';
    return { storageMode, baseUrl, maxSizeMb };
  }

  /**
   * 网页深链用的站点根（site.baseUrl，V170）：IM 卡片「会话详情」等链接的 origin 来源。
   * 留空回落上传基础地址——两者都空时返回 null，调用方据此不渲染深链按钮。
   */
  async getSiteBaseUrl(): Promise<string | null> {
    const site = (await this.getText(SITE_BASE_URL_KEY)).trim();
    if (site !== '') return site;
    const upload = (await this.getText(UPLOAD_BASE_URL_KEY)).trim();
    return upload === '' ? null : upload;
  }

  async getTavilyConfig(): Promise<TavilySettings> {
    const apiKey = await this.getSecret(TAVILY_API_KEY_KEY);
    return {
      apiKey,
      baseUrl: DEFAULT_TAVILY_BASE_URL,
      connectTimeout: DEFAULT_TAVILY_CONNECT_TIMEOUT,
      readTimeout: DEFAULT_TAVILY_READ_TIMEOUT,
      maxResults: DEFAULT_TAVILY_MAX_RESULTS,
    };
  }

  async getTinyFishConfig(): Promise<TinyFishSettings> {
    const apiKey = await this.getSecret(TINYFISH_API_KEY_KEY);
    return {
      apiKey,
      baseUrl: DEFAULT_TINYFISH_BASE_URL,
      connectTimeout: DEFAULT_TINYFISH_CONNECT_TIMEOUT,
      readTimeout: DEFAULT_TINYFISH_READ_TIMEOUT,
    };
  }

  /** 匿名分享链接（P3）：默认关闭。未配置或非 true/1 一律视为关闭。 */
  async shareTokenLinksEnabled(): Promise<boolean> {
    return this.getBool(SHARE_TOKEN_LINKS_ENABLED_KEY);
  }

  /** 管理后台菜单隐藏列表（部署级全局配置，缺省全部显示；坏数据按全部显示容错）。 */
  async getAdminMenuHidden(): Promise<string[]> {
    return parseAdminMenuHidden(await this.getValue(ADMIN_MENU_HIDDEN_KEY));
  }

  /** 全网搜索统一配置：provider 由后台「网络工具 → 搜索实现」切换，默认 tavily（向后兼容）。 */
  async getWebSearchConfig(): Promise<WebSearchConfig> {
    const [providerRaw, tavily, tinyfish] = await Promise.all([
      this.getText(WEB_SEARCH_PROVIDER_KEY, DEFAULT_WEB_SEARCH_PROVIDER),
      this.getTavilyConfig(),
      this.getTinyFishConfig(),
    ]);
    const provider: WebSearchProvider = providerRaw === 'tinyfish' ? 'tinyfish' : 'tavily';
    return { provider, tavily, tinyfish };
  }

  /** Agent 运行参数：线程池与 WS 超时均在启动时构建，修改后需重启后端生效。 */
  async getAgentRuntimeConfig(): Promise<AgentRuntimeSettings> {
    const [sizeRaw, maxRaw, queueRaw, idleRaw] = await Promise.all([
      this.getText(AGENT_THREAD_POOL_SIZE_KEY),
      this.getText(AGENT_THREAD_POOL_MAX_KEY),
      this.getText(AGENT_THREAD_POOL_QUEUE_KEY),
      this.getText(WS_IDLE_TIMEOUT_MS_KEY),
    ]);
    return {
      threadPoolSize: parsePositiveInt(sizeRaw) ?? DEFAULT_AGENT_THREAD_POOL_SIZE,
      threadPoolMax: parsePositiveInt(maxRaw) ?? DEFAULT_AGENT_THREAD_POOL_MAX,
      threadPoolQueue: parsePositiveInt(queueRaw) ?? DEFAULT_AGENT_THREAD_POOL_QUEUE,
      wsIdleTimeoutMs: parsePositiveInt(idleRaw) ?? DEFAULT_WS_IDLE_TIMEOUT_MS,
    };
  }

  /** 任务通知调度参数：调度器每轮读取，保存后即时生效。 */
  async getNotificationTuningConfig(): Promise<NotificationTuningSettings> {
    const [delayRaw, batchRaw, attemptsRaw] = await Promise.all([
      this.getText(NOTIFY_WORKER_DELAY_MS_KEY),
      this.getText(NOTIFY_BATCH_SIZE_KEY),
      this.getText(NOTIFY_MAX_ATTEMPTS_KEY),
    ]);
    return {
      workerDelayMs: parsePositiveInt(delayRaw) ?? DEFAULT_NOTIFY_WORKER_DELAY_MS,
      batchSize: parsePositiveInt(batchRaw) ?? DEFAULT_NOTIFY_BATCH_SIZE,
      maxAttempts: parsePositiveInt(attemptsRaw) ?? DEFAULT_NOTIFY_MAX_ATTEMPTS,
    };
  }

  /**
   * 邮件通知（SMTP）配置（V162）。发送时实时读取：保存后即时生效，不在服务内缓存。
   * 缺行回落默认值（端口 465 / 隐式 TLS），enabled 缺行视为关闭。
   */
  async getEmailSmtpConfig(): Promise<EmailSmtpSettings> {
    const [enabled, host, portRaw, secureRaw, user, password, fromAddr] = await Promise.all([
      this.getBool(NOTIFY_EMAIL_ENABLED_KEY),
      this.getText(NOTIFY_EMAIL_SMTP_HOST_KEY),
      this.getText(NOTIFY_EMAIL_SMTP_PORT_KEY, String(DEFAULT_NOTIFY_EMAIL_SMTP_PORT)),
      // 缺行回落 V162 seed 默认值：465 + 隐式 TLS
      this.getText(NOTIFY_EMAIL_SMTP_SECURE_KEY, '1'),
      this.getText(NOTIFY_EMAIL_SMTP_USER_KEY),
      this.getSecret(NOTIFY_EMAIL_SMTP_PASSWORD_KEY),
      this.getText(NOTIFY_EMAIL_FROM_ADDR_KEY),
    ]);
    return {
      enabled,
      smtpHost: host.trim(),
      smtpPort: parsePortNumber(portRaw) ?? DEFAULT_NOTIFY_EMAIL_SMTP_PORT,
      smtpUser: user.trim(),
      smtpPassword: password,
      fromAddr: fromAddr.trim(),
      useTls: isEnabledFlag(secureRaw),
    };
  }

  /** 邮件渠道开关窄接口：用户保存 EMAIL 通知偏好前校验（未启用即拒绝）。 */
  async emailSmtpEnabled(): Promise<boolean> {
    return this.getBool(NOTIFY_EMAIL_ENABLED_KEY);
  }

  /** harness 调参：压缩 / LLM / 网页抓取 / Shell 会话。均启动时构建，修改后需重启后端生效。 */
  async getHarnessTuningConfig(): Promise<HarnessTuningSettings> {
    const [
      compactionEnabledRaw, contextWindowRaw, triggerRatioRaw, triggerPayloadRaw, maxSummaryRaw, loopMidwayRaw,
      rateLimitMaxRetriesRaw, rateLimitRetryDelayRaw, rateLimitMaxRetryDelayRaw,
      callTimeoutRaw, httpCallTimeoutRaw, streamIdleTimeoutRaw,
      anthropicAutoCacheRaw, anthropicCacheTtlRaw,
      webPageConnectRaw, webPageReadRaw, webPageMaxRawBytesRaw, webPageMaxOutputRaw, webPageUserAgentRaw,
      shellMaxSessionsRaw, shellIdleTimeoutRaw, shellMaxLifetimeRaw,
    ] = await Promise.all([
      this.getOpt(HARNESS_COMPACTION_ENABLED_KEY),
      this.getOpt(HARNESS_COMPACTION_CONTEXT_WINDOW_TOKENS_KEY),
      this.getOpt(HARNESS_COMPACTION_TRIGGER_RATIO_KEY),
      this.getOpt(HARNESS_COMPACTION_TRIGGER_PAYLOAD_BYTES_KEY),
      this.getOpt(HARNESS_COMPACTION_MAX_SUMMARY_TOKENS_KEY),
      this.getOpt(HARNESS_COMPACTION_LOOP_MIDWAY_KEY),
      this.getOpt(HARNESS_LLM_RATE_LIMIT_MAX_RETRIES_KEY),
      this.getOpt(HARNESS_LLM_RATE_LIMIT_RETRY_DELAY_SECONDS_KEY),
      this.getOpt(HARNESS_LLM_RATE_LIMIT_MAX_RETRY_DELAY_SECONDS_KEY),
      this.getOpt(HARNESS_LLM_CALL_TIMEOUT_SECONDS_KEY),
      this.getOpt(HARNESS_LLM_HTTP_CALL_TIMEOUT_SECONDS_KEY),
      this.getOpt(HARNESS_LLM_STREAM_IDLE_TIMEOUT_SECONDS_KEY),
      this.getOpt(HARNESS_LLM_ANTHROPIC_AUTO_CACHE_KEY),
      this.getOpt(HARNESS_LLM_ANTHROPIC_CACHE_TTL_KEY),
      this.getOpt(HARNESS_WEB_PAGE_CONNECT_TIMEOUT_KEY),
      this.getOpt(HARNESS_WEB_PAGE_READ_TIMEOUT_KEY),
      this.getOpt(HARNESS_WEB_PAGE_MAX_RAW_BYTES_KEY),
      this.getOpt(HARNESS_WEB_PAGE_MAX_OUTPUT_LENGTH_KEY),
      this.getOpt(HARNESS_WEB_PAGE_USER_AGENT_KEY),
      this.getOpt(HARNESS_SHELL_MAX_SESSIONS_KEY),
      this.getOpt(HARNESS_SHELL_IDLE_TIMEOUT_MINUTES_KEY),
      this.getOpt(HARNESS_SHELL_MAX_LIFETIME_HOURS_KEY),
    ]);
    return {
      compaction: {
        enabled: optBool(compactionEnabledRaw, true),
        contextWindowTokens: optPositiveInt(contextWindowRaw, 256000),
        triggerRatio: optRatio(triggerRatioRaw, 0.8),
        triggerPayloadBytes: optNonNegativeInt(triggerPayloadRaw, 40 * 1024 * 1024),
        maxSummaryTokens: optPositiveInt(maxSummaryRaw, 12000),
        loopMidwayCompact: optBool(loopMidwayRaw, true),
      },
      llm: {
        rateLimitMaxRetries: optPositiveInt(rateLimitMaxRetriesRaw, 10),
        rateLimitRetryDelaySeconds: optPositiveInt(rateLimitRetryDelayRaw, 2),
        rateLimitMaxRetryDelaySeconds: optPositiveInt(rateLimitMaxRetryDelayRaw, 30),
        callTimeoutSeconds: optPositiveInt(callTimeoutRaw, 120),
        httpCallTimeoutSeconds: optPositiveInt(httpCallTimeoutRaw, 180),
        streamIdleTimeoutSeconds: optPositiveInt(streamIdleTimeoutRaw, 300),
        anthropicAutoCache: optBool(anthropicAutoCacheRaw, true),
        anthropicCacheTtl: anthropicCacheTtlRaw === '1h' ? '1h' : '5m',
      },
      webPage: {
        connectTimeout: optPositiveInt(webPageConnectRaw, 10000),
        readTimeout: optPositiveInt(webPageReadRaw, 30000),
        maxRawBytes: optPositiveInt(webPageMaxRawBytesRaw, 1048576),
        maxOutputLength: optPositiveInt(webPageMaxOutputRaw, 50000),
        userAgent: webPageUserAgentRaw ?? DEFAULT_HARNESS_WEB_PAGE_USER_AGENT,
      },
      shell: {
        maxSessionsPerConversation: optPositiveInt(shellMaxSessionsRaw, 30),
        sessionIdleTimeoutMinutes: optPositiveInt(shellIdleTimeoutRaw, 30),
        sessionMaxLifetimeHours: optPositiveInt(shellMaxLifetimeRaw, 2),
      },
    };
  }

  /** 云端终端参数：启动时读取一次并固化到 TerminalManager，改后需重启后端。 */
  async getTerminalConfig(): Promise<TerminalSettings> {
    const [
      maxPerTaskRaw, maxGlobalRaw, idleTimeoutRaw, maxLifetimeRaw, outputBufferRaw,
    ] = await Promise.all([
      this.getOpt(TERMINAL_MAX_SESSIONS_PER_TASK_KEY),
      this.getOpt(TERMINAL_MAX_SESSIONS_GLOBAL_KEY),
      this.getOpt(TERMINAL_IDLE_TIMEOUT_MINUTES_KEY),
      this.getOpt(TERMINAL_MAX_LIFETIME_HOURS_KEY),
      this.getOpt(TERMINAL_OUTPUT_BUFFER_BYTES_KEY),
    ]);
    return {
      maxSessionsPerTask: optPositiveInt(maxPerTaskRaw, 5),
      maxSessionsGlobal: optPositiveInt(maxGlobalRaw, 50),
      idleTimeoutMinutes: optPositiveInt(idleTimeoutRaw, 120),
      maxLifetimeHours: optPositiveInt(maxLifetimeRaw, 24),
      outputBufferBytes: optPositiveInt(outputBufferRaw, 262144),
    };
  }

  /** OSS 未配置（region/AK/SK/bucket 任一为空）时返回 null，消费方按"未配置"处理。 */
  async getOssConfig(): Promise<OssSettings | null> {
    const [region, accessKeyId, accessKeySecret, bucket] = await Promise.all([
      this.getText(OSS_REGION_KEY),
      this.getText(OSS_ACCESS_KEY_ID_KEY),
      this.getSecret(OSS_ACCESS_KEY_SECRET_KEY),
      this.getText(OSS_BUCKET_KEY),
    ]);
    if (!hasText(region) || !hasText(accessKeyId) || !hasText(accessKeySecret) || !hasText(bucket)) {
      return null;
    }
    return { region, accessKeyId, accessKeySecret, bucket };
  }

  /** 腾讯云 COS 未配置（region/SecretId/SecretKey/bucket 任一为空）时返回 null。 */
  async getCosConfig(): Promise<CosSettings | null> {
    const [region, secretId, secretKey, bucket] = await Promise.all([
      this.getText(COS_REGION_KEY),
      this.getText(COS_SECRET_ID_KEY),
      this.getSecret(COS_SECRET_KEY_KEY),
      this.getText(COS_BUCKET_KEY),
    ]);
    if (!hasText(region) || !hasText(secretId) || !hasText(secretKey) || !hasText(bucket)) {
      return null;
    }
    return { region, secretId, secretKey, bucket };
  }

  /** 华为云 OBS 未配置（endpoint/AK/SK/bucket 任一为空）时返回 null。 */
  async getObsConfig(): Promise<ObsSettings | null> {
    const [endpoint, accessKeyId, accessKeySecret, bucket] = await Promise.all([
      this.getText(OBS_ENDPOINT_KEY),
      this.getText(OBS_ACCESS_KEY_ID_KEY),
      this.getSecret(OBS_ACCESS_KEY_SECRET_KEY),
      this.getText(OBS_BUCKET_KEY),
    ]);
    if (!hasText(endpoint) || !hasText(accessKeyId) || !hasText(accessKeySecret) || !hasText(bucket)) {
      return null;
    }
    return { endpoint, accessKeyId, accessKeySecret, bucket };
  }

  /**
   * 邮件 SMTP 组保存校验（V162）：enabled=1 时 host / port / fromAddr 必填且合法。
   * 单 key 与 batch 两条路径共用：pending 为本次待写值（secret 的 null=不修改），
   * 未提交的 key 回落已存值，避免 enabled 与 host 同批保存时漏检。
   */
  private async validateEmailSmtpGroup(pending: Map<string, string | null>): Promise<void> {
    const stored = new Map<string, SystemSetting | null>();
    for (const key of NOTIFY_EMAIL_KEYS) {
      stored.set(key, await this.settingRepo.findByKey(key));
    }
    const valueOf = (key: string): string => {
      if (pending.has(key)) {
        return pending.get(key) ?? '';
      }
      return stored.get(key)?.value ?? '';
    };
    if (!isEnabledFlag(valueOf(NOTIFY_EMAIL_ENABLED_KEY))) {
      return;
    }
    if (!hasText(valueOf(NOTIFY_EMAIL_SMTP_HOST_KEY))) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '启用邮件通知前必须填写 SMTP 服务器地址');
    }
    if (parsePortNumber(valueOf(NOTIFY_EMAIL_SMTP_PORT_KEY)) == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '启用邮件通知前必须填写有效的 SMTP 端口（1-65535）');
    }
    if (!EMAIL_PATTERN.test(valueOf(NOTIFY_EMAIL_FROM_ADDR_KEY).trim())) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '启用邮件通知前必须填写有效的邮箱格式发件人地址');
    }
  }

  /** archive 四个键或其复用的 provider 凭证键变更时，都按合并后的最终配置校验。 */
  private isBrowserReplayArchiveGroupKey(key: string): boolean {
    if (BROWSER_REPLAY_ARCHIVE_KEYS.includes(key)) return true;
    return Object.values(ARCHIVE_PROVIDER_SETTING_KEYS)
      .some((keys) => new Set<string>(Object.values(keys)).has(key));
  }

  /**
   * 回放归档组保存校验（技术方案 2026-11-30 §3.2）：enabled=true 时 provider、凭证、
   * 有效 bucket 与额外保留天数必须完整。单 key / batch 共用本次待写值 + 已存值；
   * provider 凭证与归档键同批保存时，secret 待写值是 resolveNextValue 已加密的形态。
   */
  private async validateBrowserReplayArchiveGroup(pending: Map<string, string | null>): Promise<void> {
    const stored = new Map<string, SystemSetting | null>();
    for (const key of BROWSER_REPLAY_ARCHIVE_KEYS) {
      stored.set(key, await this.settingRepo.findByKey(key));
    }
    const valueOf = (key: string): string => {
      if (pending.has(key)) return pending.get(key) ?? '';
      return stored.get(key)?.value ?? '';
    };
    if (!isEnabledFlag(valueOf(BROWSER_REPLAY_ARCHIVE_ENABLED_KEY))) return;

    const provider = parseArchiveProvider(valueOf(BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY));
    if (provider == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '启用回放归档前必须选择归档存储（oss / cos / obs）');
    }
    const config = await this.readArchiveProviderConfig(provider, pending);
    if (!hasArchiveProviderCredentials(config)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '启用回放归档前必须完整配置对应存储的 region / endpoint、AccessKey 与 Secret');
    }
    const effectiveBucket = valueOf(BROWSER_REPLAY_ARCHIVE_BUCKET_KEY).trim() || config.bucket.trim();
    if (effectiveBucket === '') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '启用回放归档前必须填写归档 Bucket 或对应存储的 Bucket');
    }
    const extraRetentionDays = Number(valueOf(BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY));
    if (!Number.isInteger(extraRetentionDays) || extraRetentionDays < 1 || extraRetentionDays > 365) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '归档额外保留天数必须为 1-365 之间的整数');
    }
  }

  /** 读取 provider 原始凭证（bucket 可空）；pending 用于 batch 保存时合并本次待写值。 */
  private async readArchiveProviderConfig(
    provider: BrowserReplayArchiveProvider,
    pending?: Map<string, string | null>,
  ): Promise<OssSettings | CosSettings | ObsSettings> {
    if (provider === 'oss') {
      const keys = ARCHIVE_PROVIDER_SETTING_KEYS.oss;
      const [region, accessKeyId, accessKeySecret, bucket] = await Promise.all([
        this.readArchiveProviderSettingValue(keys.region, pending),
        this.readArchiveProviderSettingValue(keys.accessKeyId, pending),
        this.readArchiveProviderSettingValue(keys.accessKeySecret, pending),
        this.readArchiveProviderSettingValue(keys.bucket, pending),
      ]);
      return { region, accessKeyId, accessKeySecret, bucket };
    }
    if (provider === 'cos') {
      const keys = ARCHIVE_PROVIDER_SETTING_KEYS.cos;
      const [region, secretId, secretKey, bucket] = await Promise.all([
        this.readArchiveProviderSettingValue(keys.region, pending),
        this.readArchiveProviderSettingValue(keys.secretId, pending),
        this.readArchiveProviderSettingValue(keys.secretKey, pending),
        this.readArchiveProviderSettingValue(keys.bucket, pending),
      ]);
      return { region, secretId, secretKey, bucket };
    }
    const keys = ARCHIVE_PROVIDER_SETTING_KEYS.obs;
    const [endpoint, accessKeyId, accessKeySecret, bucket] = await Promise.all([
      this.readArchiveProviderSettingValue(keys.endpoint, pending),
      this.readArchiveProviderSettingValue(keys.accessKeyId, pending),
      this.readArchiveProviderSettingValue(keys.accessKeySecret, pending),
      this.readArchiveProviderSettingValue(keys.bucket, pending),
    ]);
    return { endpoint, accessKeyId, accessKeySecret, bucket };
  }

  private async readArchiveProviderSettingValue(key: string, pending?: Map<string, string | null>): Promise<string> {
    const setting = await this.settingRepo.findByKey(key);
    const stored = setting?.value ?? '';
    if (pending?.has(key)) {
      const next = pending.get(key);
      if (setting?.isSecret === 1) {
        if (next == null) return this.decryptSecret(stored);
        return next === '' ? '' : this.decryptSecret(next);
      }
      return next ?? '';
    }
    return setting?.isSecret === 1 ? this.decryptSecret(stored) : stored;
  }

  private async resolveNextValue(setting: SystemSetting, value: string | null | undefined): Promise<string | null> {
    if (setting.settingKey === COMPANY_SSO_CONFIG_KEY) {
      const { requireHttps: _requireHttps, ...config } = this.parseCompanySsoConfig(value);
      return JSON.stringify(config);
    }
    if (setting.settingKey === ECP_CONFIG_KEY) {
      const config = this.parseEcpConfig(value);
      await this.assertInteractiveLoginRemains({
        ecpEnabled: config.enabled,
        ecpAppCode: config.appCode,
        ecpBaseUrl: config.baseUrl,
      });
      return JSON.stringify(config);
    }
    if (setting.isSecret === 1) {
      if (value == null) {
        return null;
      }
      if (value === SECRET_MASK) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '不能提交掩码值，请输入新值或留空');
      }
      await this.validateValue(setting.settingKey, value);
      if (value === '') {
        return '';
      }
      return this.encryptSecret(value);
    }
    const normalized = value != null ? value : '';
    await this.validateValue(setting.settingKey, normalized);
    return normalized;
  }

  private encryptSecret(plaintext: string): string {
    if (!hasText(this.secretKey)) {
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, 'SETTINGS_SECRET 未配置，无法保存加密配置项');
    }
    return encryptAesGcmNonNull(plaintext, this.secretKey);
  }

  private decryptSecret(stored: string): string {
    if (!hasText(this.secretKey)) {
      return '';
    }
    try {
      return decryptAesGcm(stored, this.secretKey, '配置解密失败');
    } catch {
      console.error('SystemSetting decrypt failed, treat as unset (SETTINGS_SECRET changed?)');
      return '';
    }
  }

  private masked(setting: SystemSetting): SystemSetting {
    return {
      ...setting,
      value: setting.isSecret === 1 && hasText(setting.value ?? '') ? SECRET_MASK : (setting.value ?? ''),
    };
  }

  private async getBool(key: string): Promise<boolean> {
    const raw = await this.getText(key);
    return raw === 'true' || raw === '1';
  }

  private async getText(key: string, fallback = ''): Promise<string> {
    const setting = await this.settingRepo.findByKey(key);
    const value = setting?.value ?? '';
    return hasText(value) ? value : fallback;
  }

  /** 未设置（NULL/空串）返回 null，由消费方回落代码默认值。 */
  private async getOpt(key: string): Promise<string | null> {
    const setting = await this.settingRepo.findByKey(key);
    const value = setting?.value ?? '';
    return hasText(value) ? value : null;
  }

  private async getSecret(key: string): Promise<string> {
    const setting = await this.settingRepo.findByKey(key);
    const stored = setting?.value ?? '';
    return hasText(stored) ? this.decryptSecret(stored) : '';
  }

  /** 读取 secret 配置并解密；未设置或解密失败返回空串。供需要明文的业务方（如 Jev 前置决策）使用。 */
  async getSecretValue(key: string): Promise<string> {
    return this.getSecret(key);
  }

  private applyRuntimeValues(settings: SystemSetting[]): void {
    const runtimeValues: Record<string, string> = {
      'workspace.root': this.runtime.workspaceRoot,
      'skills.dir': this.runtime.skillsDir,
    };
    for (const setting of settings) {
      if (runtimeValues[setting.settingKey] != null) {
        setting.value = runtimeValues[setting.settingKey];
      }
    }
  }

  async getOpenApiCallLogRetentionDays(): Promise<number> {
    const raw = await this.getOpt('openapi.callLogRetentionDays');
    const n = raw == null ? NaN : Number(raw);
    return Number.isInteger(n) && n > 0 ? n : 90;
  }

  /** 哨兵轮询记录保留天数（signal.checkRetentionDays，V148；默认 90）。 */
  async getSignalCheckRetentionDays(): Promise<number> {
    const raw = await this.getOpt('signal.checkRetentionDays');
    const n = raw == null ? NaN : Number(raw);
    return Number.isInteger(n) && n > 0 ? n : 90;
  }

  /**
   * 会话搜索阈值（V245「会话搜索」卡片）：每次搜索现读、不缓存，管理员改完下一次搜索即生效。
   * 缺行 / 空值 / 非法值 / 越界一律回落默认值，不夹取（口径见 message-search.ts 的 SESSION_SEARCH_LIMIT_RULES）。
   */
  async getSessionSearchLimits(): Promise<SessionSearchRuntimeLimits> {
    const rules = SESSION_SEARCH_LIMIT_RULES;
    const [maxDays, scanSessions, timeoutMs, concurrencyPerUser, concurrencyGlobal] = await Promise.all([
      this.getOpt(rules.maxDays.key),
      this.getOpt(rules.scanSessions.key),
      this.getOpt(rules.timeoutMs.key),
      this.getOpt(rules.concurrencyPerUser.key),
      this.getOpt(rules.concurrencyGlobal.key),
    ]);
    return resolveSessionSearchLimits({ maxDays, scanSessions, timeoutMs, concurrencyPerUser, concurrencyGlobal });
  }

  /** 浏览器直播录制开关（browserLive.recordEnabled，V202；默认关）。 */
  async getBrowserLiveRecordEnabled(): Promise<boolean> {
    return this.getBool(BROWSER_LIVE_RECORD_ENABLED_KEY);
  }

  /** 浏览器直播回放本地保留天数（V202；0=不按天清理本地，也不自动归档；非法回落 7，上限 365）。每轮清理现读。 */
  async getBrowserReplayTtlDays(): Promise<number> {
    return clampCleanupDays(await this.getOpt(BROWSER_REPLAY_TTL_DAYS_KEY));
  }

  /** 浏览器回放归档配置（技术方案 2026-11-30 §3）：实时读库，保存后下一轮 lifecycle 生效。 */
  async getBrowserReplayArchiveConfig(): Promise<BrowserReplayArchiveConfig> {
    const [enabledRaw, providerRaw, bucketRaw, extraRetentionDaysRaw] = await Promise.all([
      this.getOpt(BROWSER_REPLAY_ARCHIVE_ENABLED_KEY),
      this.getOpt(BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY),
      this.getOpt(BROWSER_REPLAY_ARCHIVE_BUCKET_KEY),
      this.getOpt(BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY),
    ]);
    const bucket = bucketRaw?.trim() ?? '';
    return {
      enabled: isEnabledFlag(enabledRaw),
      provider: parseArchiveProvider(providerRaw),
      bucket: bucket === '' ? null : bucket,
      extraRetentionDays: clampArchiveRetentionDays(extraRetentionDaysRaw),
    };
  }

  /**
   * 读取归档复用的 provider 凭证，并把有效 bucket 固定为
   * archiveBucket.trim() || providerBucket.trim()。provider bucket 可空（允许只配归档 bucket）；
   * 凭证或最终 bucket 不完整时返回 null。
   */
  getArchiveStorageConfig(provider: 'oss', bucket?: string | null): Promise<OssSettings | null>;
  getArchiveStorageConfig(provider: 'cos', bucket?: string | null): Promise<CosSettings | null>;
  getArchiveStorageConfig(provider: 'obs', bucket?: string | null): Promise<ObsSettings | null>;
  getArchiveStorageConfig(provider: BrowserReplayArchiveProvider, bucket?: string | null): Promise<OssSettings | CosSettings | ObsSettings | null>;
  async getArchiveStorageConfig(provider: BrowserReplayArchiveProvider, bucket?: string | null): Promise<OssSettings | CosSettings | ObsSettings | null> {
    const config = await this.readArchiveProviderConfig(provider);
    const effectiveBucket = (bucket ?? '').trim() || config.bucket.trim();
    if (!hasArchiveProviderCredentials(config) || effectiveBucket === '') return null;
    return { ...config, bucket: effectiveBucket };
  }

  /** shell 输出 / 网页全文保留天数（V202 后台化存量 env 口径；0=不清理；非法回落 7，上限 365）。每轮清理现读。 */
  async getShellOutputMaxAgeDays(): Promise<number> {
    return clampCleanupDays(await this.getOpt(SHELL_OUTPUT_MAX_AGE_DAYS_KEY));
  }

  /**
   * 自定义 HTTP 工具内网放行清单（V163）：CIDR JSON 数组 → 合法 CIDR 列表。
   * 非法/缺失按空数组处理（=一律按私网拒绝，失败即拒绝不放开）。
   */
  async getPrivateAllowlistCidrs(): Promise<string[]> {
    const raw = await this.getText(HTTP_TOOL_PRIVATE_ALLOWLIST_KEY);
    return parseCidrList(raw);
  }

  async isOpenApiTokenAutoDisableEnabled(): Promise<boolean> {
    const raw = await this.getText('openapi.tokenAutoDisable.enabled', 'true');
    return raw === 'true' || raw === '1';
  }

  async getOpenApiTokenAutoDisableThreshold(): Promise<number> {
    const raw = await this.getOpt('openapi.tokenAutoDisableThreshold');
    const n = raw == null ? NaN : Number(raw);
    return Number.isInteger(n) && n > 0 ? n : 10;
  }

  /**
   * 密码登录关掉之后，登录页必须还剩飞书 OAuth 或 ECP 之一。
   * 飞书 OAuth 与登录按钮同一口径：开关打开且 App ID 不是占位值。
   */
  private async assertInteractiveLoginRemains(overrides: {
    password?: boolean
    feishuEnabled?: boolean
    feishuAppId?: string
    ecpEnabled?: boolean
    ecpAppCode?: string
    ecpBaseUrl?: string
  } = {}): Promise<void> {
    const passwordOn = overrides.password ?? await this.passwordLoginEnabled();
    if (passwordOn) return;
    const feishu = await this.getFeishuOAuthConfig();
    const ecp = await this.getEcpConfig();
    const feishuEnabled = overrides.feishuEnabled ?? feishu.enabled;
    const feishuAppId = (overrides.feishuAppId ?? feishu.appId).trim();
    const ecpEnabled = overrides.ecpEnabled ?? ecp.enabled;
    const ecpAppCode = overrides.ecpAppCode ?? ecp.appCode;
    const ecpBaseUrl = overrides.ecpBaseUrl ?? ecp.baseUrl;
    const feishuOn = feishuEnabled && hasText(feishuAppId) && feishuAppId !== '1234567890';
    const ecpOn = ecpEnabled && hasText(ecpAppCode) && hasText(ecpBaseUrl);
    if (!feishuOn && !ecpOn) {
      throw new BusinessException(
        ErrorCode.PARAM_INVALID,
        '至少保留一种登录方式。关闭账号密码登录前，请先启用飞书 OAuth（填写真实 App ID）或 ECP 飞书登录',
      );
    }
  }

  /**
   * 判断本次写入是否把云端审批策略从「有模型」变为「无模型」（清空引用）。
   * 读取现有值失败按「未清空」处理：不阻断保存，运行期 resolver 自行降级。
   */
  private async cloudApprovalPolicyClearsModel(value: string | null | undefined): Promise<boolean> {
    const nextHasModel = value != null && value.trim() !== ''
      && parseCloudApprovalPolicy(value).decisionModelId != null;
    if (nextHasModel) return false;
    try {
      const existing = await this.settingRepo.findByKey(CLOUD_APPROVAL_POLICY_KEY);
      return existing != null && parseCloudApprovalPolicy(existing.value).decisionModelId != null;
    } catch {
      return false;
    }
  }

  private async validateValue(key: string, value: string | null | undefined): Promise<void> {
    if (key === ADMIN_MENU_HIDDEN_KEY) {
      this.validateAdminMenuHidden(value);
      return;
    }
    if (key === PASSWORD_LOGIN_ENABLED_KEY) {
      if (!/^(true|false)$/i.test((value ?? '').trim())) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '账号密码登录开关必须为 true 或 false');
      }
      if (/^false$/i.test(value!.trim())) {
        await this.assertInteractiveLoginRemains({ password: false });
      }
      return;
    }
    if (key === FEISHU_ENABLED_KEY && /^(false|0)$/i.test((value ?? '').trim())) {
      await this.assertInteractiveLoginRemains({ feishuEnabled: false });
    }
    if (key === FEISHU_APP_ID_KEY) {
      await this.assertInteractiveLoginRemains({ feishuAppId: value ?? '' });
    }
    if (key === WEIXIN_AGENT_ID_KEY || key === EMBED_AGENT_ID_KEY) {
      await this.validateAgentIdSetting(key, value, key === WEIXIN_AGENT_ID_KEY ? '微信智能体' : '浮窗助手');
      return;
    }
    if (key === APPROVAL_DECISION_MODEL_ID_KEY) {
      if (!hasText(value)) {
        return;
      }
      const parsed = parseLongId(value!.trim());
      if (parsed == null || parsed <= 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '前置决策模型必须是有效的模型 ID');
      }
      const model = await this.modelLookup.findById(parsed);
      if (!model || model.deleted === 1 || (model.modelType ?? '') !== 'decision'
        || model.status !== 1 || model.authType !== 'api_key') {
        throw new BusinessException(
          ErrorCode.PARAM_INVALID,
          '指定的模型不是可用的决策模型（需启用中的 decision 模型且使用 API Key 凭证）',
        );
      }
      if (!hasText(model.baseUrl) || !hasText(model.modelId) || !hasText(model.apiKey)) {
        throw new BusinessException(
          ErrorCode.PARAM_INVALID,
          '指定的决策模型缺少端点、模型名或 API Key，请先在模型管理中补全',
        );
      }
      return;
    }
    if (key === WEIXIN_MODEL_ID_KEY || key === SESSION_TITLE_MODEL_ID_KEY || key === GIT_COMMIT_MESSAGE_MODEL_ID_KEY
      || key === APPROVAL_MODEL_ID_KEY || key === MEMORY_EXTRACTION_MODEL_ID_KEY
      || key === COMPACTION_MODEL_ID_KEY) {
      if (!hasText(value)) {
        return;
      }
      const parsed = parseLongId(value!.trim());
      if (parsed == null) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '模型配置必须是有效的模型 ID');
      }
      const model = await this.modelLookup.findById(parsed);
      if (!model) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '指定的模型不存在');
      }
      return;
    }
    if (key === CLOUD_APPROVAL_POLICY_KEY) {
      // 整体 JSON 结构校验：通用 PUT 与云端审批专用 PUT 走同一分支，不可绕过。
      // 空值放行（运行期 parseCloudApprovalPolicy 回落关闭态，不查模型不发请求），
      // 但「现有策略有模型 → 新值无模型」属于清空引用，同样要过 FORCE_ON 守卫。
      const clearsModel = await this.cloudApprovalPolicyClearsModel(value);
      if (value != null && value.trim() !== '') {
        try {
          normalizeCloudApprovalPolicyInput(JSON.parse(value));
        } catch (e) {
          throw new BusinessException(
            ErrorCode.PARAM_INVALID,
            e instanceof BusinessException ? (e as BusinessException).message : `云端审批策略不合法：${(e as Error).message}`,
          );
        }
      }
      if (clearsModel && this.cloudApprovalForceOnCount) {
        const forceOn = await this.cloudApprovalForceOnCount();
        if (forceOn > 0) {
          throw new BusinessException(
            ErrorCode.PARAM_INVALID,
            `仍有 ${forceOn} 个用户强制开启云端审批，清空决策模型前请先改回跟随或强制关闭`,
          );
        }
      }
      return;
    }
    if (!hasText(value)) {
      return;
    }
    // 会话搜索五个阈值带取值区间（V245）：直接调 API / CLI 写入也要拦住越界值，不能只靠后台输入框。
    // 必须排在下面的 *Days / *TimeoutMs 后缀规则之前——那条只校验正整数。
    const searchLimitField = sessionSearchLimitFieldByKey(key);
    if (searchLimitField != null) {
      validateSessionSearchLimitValue(searchLimitField, value);
      return;
    }
    // 回放本地 TTL 是唯一允许保存 0 的 *Days 键；不能批量放宽其它 TTL。
    if (key === BROWSER_REPLAY_TTL_DAYS_KEY) {
      const days = Number(value);
      if (!Number.isInteger(days) || days < 0 || days > 365) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '浏览器回放本地保留天数必须为 0-365 之间的整数');
      }
      return;
    }
    if (key === BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS_KEY) {
      const days = Number(value);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '归档额外保留天数必须为 1-365 之间的整数');
      }
      return;
    }
    if (key === BROWSER_REPLAY_ARCHIVE_PROVIDER_KEY && !isArchiveProvider(value!)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '归档存储仅支持 oss / cos / obs');
    }
    if (key.endsWith('Days') || key.endsWith('Size') || key.endsWith('SizeMb')
      || key.endsWith('TimeoutMs') || key.endsWith('DelayMs')
      || key === NOTIFY_BATCH_SIZE_KEY || key === NOTIFY_MAX_ATTEMPTS_KEY
      || key === AGENT_THREAD_POOL_SIZE_KEY || key === AGENT_THREAD_POOL_MAX_KEY || key === AGENT_THREAD_POOL_QUEUE_KEY
      || key === 'openapi.tokenAutoDisableThreshold') {
      const number = Number(value);
      if (!Number.isInteger(number) || number <= 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '配置值必须为正整数');
      }
    }
    if (key.endsWith('enabled') && !(value!.toLowerCase() === 'true' || value!.toLowerCase() === 'false')) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '开关值必须为 true 或 false');
    }
    if ((HARNESS_INT_KEYS.has(key) || TERMINAL_INT_KEYS.has(key)) && (parsePositiveInt(value) == null)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '配置值必须为正整数');
    }
    if (key === HARNESS_COMPACTION_TRIGGER_RATIO_KEY) {
      const ratio = Number(value);
      if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '压缩触发比例必须为 0~1 之间的小数');
      }
    }
    if (key === HARNESS_COMPACTION_TRIGGER_PAYLOAD_BYTES_KEY) {
      const bytes = Number(value);
      if (!Number.isInteger(bytes) || bytes < 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '请求体体积阈值必须为非负整数（字节，0 表示关闭）');
      }
    }
    if (HARNESS_BOOL_KEYS.has(key) && !(value!.toLowerCase() === 'true' || value!.toLowerCase() === 'false')) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '开关值必须为 true 或 false');
    }
    if (key === HARNESS_LLM_ANTHROPIC_CACHE_TTL_KEY && value !== '5m' && value !== '1h') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '缓存 TTL 仅支持 5m 或 1h');
    }
    if (key === UPLOAD_STORAGE_MODE_KEY && value !== 'local' && value !== 'oss' && value !== 'cos' && value !== 'obs') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '上传存储模式仅支持 local / oss / cos / obs');
    }
    if (key === HTTP_TOOL_PRIVATE_ALLOWLIST_KEY) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value!);
      } catch {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '内网放行清单必须是 JSON 数组，如 ["10.0.0.0/8"]');
      }
      if (!Array.isArray(parsed)) {
        throw new BusinessException(
          ErrorCode.PARAM_INVALID,
          '内网放行清单必须是 JSON 数组（CIDR 列表），如 ["10.0.0.0/8","192.168.1.0/24"]',
        );
      }
      if (!parsed.every((item) => typeof item === 'string' && isValidCidr(item))) {
        throw new BusinessException(
          ErrorCode.PARAM_INVALID,
          '内网放行清单必须是 CIDR 数组（IPv4，可带 /前缀，如 ["10.0.0.0/8","192.168.1.0/24"]）；环回与云元数据端点永不允许放行',
        );
      }
      // 文案声称永不放行的段必须在保存时就拒掉：执行内核虽另有硬拒兜底，
      // 但静默接受会让管理员得到「配了却不生效」的项，排查时没有任何反馈。
      const hardDenied = (parsed as string[]).filter((item) => cidrOverlapsHardDeniedNet(item));
      if (hardDenied.length > 0) {
        throw new BusinessException(
          ErrorCode.PARAM_INVALID,
          `内网放行清单不允许包含环回（127.0.0.0/8）或云元数据（169.254.169.254）网段：${hardDenied.slice(0, 3).join('、')}`,
        );
      }
      return;
    }
    if (key === CONTAINER_INHERIT_HOST_HOSTS_KEY && !/^(true|false)$/i.test(value!.trim())) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '容器域名解析继承开关必须为 true 或 false');
    }
    if (key === CONTAINER_AUTO_UPGRADE_SETTING_KEY && !isContainerAutoUpgradeValueValid(value)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '容器自动升级开关必须为 true 或 false');
    }
    if (key === CONTAINER_EXTRA_HOSTS_KEY) {
      const parsed = parseExtraHostsValue(value);
      if (!parsed.ok) {
        throw new BusinessException(
          ErrorCode.PARAM_INVALID,
          `容器域名解析规则不合法：${parsed.errors.slice(0, 3).join('；')}`,
        );
      }
      return;
    }
    if (key === WEB_SEARCH_PROVIDER_KEY && value !== 'tavily' && value !== 'tinyfish') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '搜索实现仅支持 tavily 或 tinyfish');
    }
    if (key === LDAP_URL_KEY && !/^ldaps?:\/\//i.test(value!)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'LDAP 服务地址必须以 ldap:// 或 ldaps:// 开头');
    }
    if (key === NOTIFY_EMAIL_SMTP_PORT_KEY && parsePortNumber(value) == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'SMTP 端口必须是 1-65535 之间的整数');
    }
    if (key === NOTIFY_EMAIL_FROM_ADDR_KEY && !EMAIL_PATTERN.test(value!.trim())) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '发件人地址必须是有效的邮箱格式');
    }
    if (key === NOTIFY_EMAIL_SMTP_SECURE_KEY && !/^(true|false|1|0)$/i.test(value!.trim())) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'TLS 开关值必须为 true / false 或 1 / 0');
    }
    if (key === FEISHU_REDIRECT_URI_KEY && !/^https?:\/\//i.test(value!)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '飞书回调地址必须以 http:// 或 https:// 开头');
    }
    if (key === DINGTALK_OAUTH_REDIRECT_URI_KEY && !/^https?:\/\//i.test(value!)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '钉钉回调地址必须以 http:// 或 https:// 开头');
    }
    if (key === UPLOAD_BASE_URL_KEY && !/^https?:\/\//i.test(value!)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '上传基础地址必须以 http:// 或 https:// 开头');
    }
    if (key === SITE_BASE_URL_KEY && !/^https?:\/\//i.test(value!)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '站点根地址必须以 http:// 或 https:// 开头');
    }
  }

  /**
   * 菜单隐藏列表形状校验：JSON 数组、元素为 / 开头的路由路径、去重后 ≤ ADMIN_MENU_HIDDEN_MAX 项、
   * 禁止 /settings（配置入口自身被藏后管理员将无法通过界面恢复；后端拒收是防绕过前端的防御纵深）。
   * 空值 / 空数组 = 恢复全部显示，放行。
   */
  private validateAdminMenuHidden(value: string | null | undefined): void {
    const raw = (value ?? '').trim();
    if (raw === '' || raw === '[]') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '菜单隐藏配置必须是 JSON 数组');
    }
    if (!Array.isArray(parsed)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '菜单隐藏配置必须是 JSON 数组');
    }
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== 'string') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '菜单隐藏配置的元素必须是以 / 开头的路由路径');
      }
      // 先 trim 再判定：读侧 parseAdminMenuHidden 会 trim，此处同步口径，防止 '/settings ' 之类的变体绕过。
      const path = item.trim();
      if (!path.startsWith('/')) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '菜单隐藏配置的元素必须是以 / 开头的路由路径');
      }
      if (path === '/settings') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '「系统设置」不可隐藏，否则将无法恢复菜单配置');
      }
      seen.add(path);
    }
    if (seen.size > ADMIN_MENU_HIDDEN_MAX) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `菜单隐藏配置最多 ${ADMIN_MENU_HIDDEN_MAX} 项`);
    }
  }

  /**
   * Agent ID 类配置（weixin.agentId / embed.agentId）保存校验：空值放行（回落默认 Agent 语义）；
   * 非数字 / Agent 不存在 / 新指向已停用 Agent 一律拒绝（值与存量相同则豁免，允许保存其他字段）。
   */
  private async validateAgentIdSetting(key: string, value: string | null | undefined, label: string): Promise<void> {
    if (!hasText(value)) {
      return;
    }
    const parsed = parseLongId(value!.trim());
    if (parsed == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `${label}配置必须是有效的 Agent ID`);
    }
    const agent = await this.agentLookup.findById(parsed);
    if (!agent) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '指定的 Agent 不存在');
    }
    if (agent.enabled === 0) {
      const current = (await this.settingRepo.findByKey(key))?.value ?? '';
      if (current.trim() !== value!.trim()) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '指定的 Agent 已停用');
      }
    }
  }
}

function parseLongId(value: string): number | null {
  if (!/^-?\d+$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * 解析菜单隐藏列表：容错（坏 JSON / 非数组 / 非字符串元素 / 空白项全部忽略，重复项去重），永不抛错。
 * 读取侧 fail-open：任何异常都按「全部显示」处理。
 */
export function parseAdminMenuHidden(raw: string | null | undefined): string[] {
  if (raw == null || raw.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const path = item.trim();
      if (path === '' || !path.startsWith('/') || out.includes(path)) continue;
      out.push(path);
    }
    return out;
  } catch {
    return [];
  }
}

function parsePositiveInt(value: string | null | undefined): number | null {
  if (!hasText(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** SMTP 端口合法区间 1-65535；越界/非整数按未配置处理（回落默认 465）。 */
function parsePortNumber(value: string | null | undefined): number | null {
  if (!hasText(value)) {
    return null;
  }
  const parsed = Number(value!.trim());
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : null;
}

/** 设置行布尔语义：true / 1（大小写不敏感）为开，其余（含空）为关。 */
function isEnabledFlag(raw: string | null | undefined): boolean {
  const normalized = (raw ?? '').trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

function isArchiveProvider(value: string): value is BrowserReplayArchiveProvider {
  const normalized = value.trim().toLowerCase();
  return normalized === 'oss' || normalized === 'cos' || normalized === 'obs';
}

function parseArchiveProvider(raw: string | null | undefined): BrowserReplayArchiveProvider | null {
  if (raw == null) return null;
  return isArchiveProvider(raw) ? raw.trim().toLowerCase() as BrowserReplayArchiveProvider : null;
}

/** provider 凭证完整性不包含 bucket：归档允许只配 archive bucket。 */
function hasArchiveProviderCredentials(config: OssSettings | CosSettings | ObsSettings): boolean {
  if ('secretId' in config) {
    return hasText(config.region) && hasText(config.secretId) && hasText(config.secretKey);
  }
  if ('endpoint' in config) {
    return hasText(config.endpoint) && hasText(config.accessKeyId) && hasText(config.accessKeySecret);
  }
  return hasText(config.region) && hasText(config.accessKeyId) && hasText(config.accessKeySecret);
}

/** 归档额外保留天数：非法/非正回落 90，上限 365；保存校验负责拒绝越界。 */
function clampArchiveRetentionDays(raw: string | null | undefined): number {
  if (!hasText(raw)) return DEFAULT_BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS;
  const days = Number(raw);
  return Number.isInteger(days) && days > 0
    ? Math.min(days, 365)
    : DEFAULT_BROWSER_REPLAY_ARCHIVE_EXTRA_RETENTION_DAYS;
}

function optBool(raw: string | null, fallback: boolean): boolean {
  if (raw == null) return fallback;
  // 与 validateValue 的开关校验口径一致（大小写不敏感），避免 'True' 能写入却被回落成默认值
  const normalized = raw.toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0' || normalized === '') return false;
  return fallback;
}

function optPositiveInt(raw: string | null, fallback: number): number {
  return parsePositiveInt(raw) ?? fallback;
}

/** 允许 0（表示关闭）的非负整数配置；非法值回落默认。 */
function optNonNegativeInt(raw: string | null, fallback: number): number {
  if (!hasText(raw)) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** 清理时效类配置（V202）：允许 0=关闭该类清理；非法回落 7；上限 365 天防误设超大留存。 */
function clampCleanupDays(raw: string | null): number {
  return Math.min(optNonNegativeInt(raw, 7), 365);
}

/**
 * 正整数区间防呆（2026-11-30 播报参数）：非正整数/非法值回落默认，再 clamp 到 [min, max]。
 * settings 写入侧只校验正整数（HARNESS_INT_KEYS），区间收拢在读取侧——运维写 0/负数/超界值
 * 不会把执行打到异常区间，而是按最近的合法值运行。
 */
function clampRoundedInt(raw: string | null, fallback: number, min: number, max: number): number {
  return Math.min(Math.max(optPositiveInt(raw, fallback), min), max);
}

function optRatio(raw: string | null, fallback: number): number {
  if (raw == null) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : fallback;
}
