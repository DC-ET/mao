import { accessSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { formatDateTime } from '../common/json.js';
import { ASKPASS, gitAskpassEnv, gitTokenEnvKey } from '../common/git-askpass.js';
import { isReservedEnvKey } from '../common/sensitive-env.js';
import type { OpenRunInput, OpenRunResult, OpenRunService } from '../openapi/open-run.service.js';
import { OPEN_RUN_MESSAGE_MAX_LENGTH } from '../common/limits.js';
import type { SignalWatcher, SignalWatcherCheck, SignalBusyMode, SignalCompareMode, SignalProbeType, SignalTriggerMode, SignalWatcherStatus } from './types.js';
import {
  isScriptCompareMode,
  isSignalBusyMode,
  isSignalCompareMode,
  isSignalProbeType,
  isSignalTriggerMode,
  isSignalWatcherStatus,
  SIGNAL_AUTO_PAUSE_THRESHOLD_MAX,
  SIGNAL_AUTO_PAUSE_THRESHOLD_MIN,
  SIGNAL_PROBE_METHODS,
  WATCHER_WARNING_TRIGGER_RATE_LIMITED,
} from './types.js';
import type { MysqlSignalWatcherRepository, MysqlSignalCheckRepository } from './signal.repository.js';
import type { SignalSecretCipher } from './signal-cipher.js';
import { assertProbeHeaders, assertProbeUrl, isSensitiveProbeHeader, maskProbeHeaders, SECRET_MASK } from './probe-validate.js';
import { executeProbe, type ProbeResult } from './probe-client.js';
import { executeScriptProbe, type ScriptProbeResult } from './script-probe.js';
import { ContainerScriptProbe, ScriptProbeInfrastructureError } from '../harness/container/container-script-probe.js';
import type { ScriptProbeFrameCredentials } from '../harness/container/runtime-channel-protocol.js';
import { resolveProbeHeaders, type WatcherCredentialResolver } from './watcher-credential-resolver.js';
import { isUnder } from '../harness/safety/path-sandbox.js';
import { harnessLog } from '../harness/log.js';
import {
  buildDiff,
  computeValueHash,
  ProbeValueError,
  renderWatcherPrompt,
  truncateSnippet,
  valueTextForDiff,
} from './watcher.logic.js';

/** 触发频次上限：同一哨兵每小时最多 4 次（决策 7）。 */
export const WATCHER_MAX_TRIGGERS_PER_HOUR = 4;
/** 退避倍率上限（决策 10）。 */
export const BACKOFF_MAX_FACTOR = 32;
/** 轮询间隔钳制（分钟）。 */
export const WATCHER_MIN_INTERVAL_MINUTES = 1;
export const WATCHER_MAX_INTERVAL_MINUTES = 1440;
/** 详情默认返回的最近轮询记录条数。 */
export const WATCHER_RECENT_CHECKS = 50;
/** 立即测试端点返回的响应体样本长度。 */
export const WATCHER_TEST_SAMPLE_CHARS = 200;
/**
 * 单次触发（openRun.run）的最长等待时间：从触发调用到拿到准入结论（直跑/入队）。
 * 有界兜底，防止等会话锁/下游异常时哨兵单飞被一条记录永久占住、后续轮询全被吞。
 * 超时按触发失败落 error、推进基线并释放单飞标记。
 */
export const WATCHER_TRIGGER_TIMEOUT_MS = 60_000;
/** 立即测试端点脚本探针的 stdout 样本长度（技术方案 §4 步骤 4.2 定案 500 字）。 */
export const SCRIPT_PROBE_TEST_SAMPLE_CHARS = 500;

// ── Shell 脚本探针（V189，技术方案 §3.3 值表）───────────────────────────────
/** 脚本超时默认值（script_timeout_seconds 为 NULL 时生效）。 */
export const SCRIPT_PROBE_DEFAULT_TIMEOUT_SECONDS = 60;
/** 脚本超时可配范围（秒）。 */
export const SCRIPT_PROBE_MIN_TIMEOUT_SECONDS = 5;
export const SCRIPT_PROBE_MAX_TIMEOUT_SECONDS = 300;
/** 脚本哨兵轮询间隔下限（分钟），与 HTTP 哨兵相同。 */
export const SCRIPT_PROBE_MIN_INTERVAL_MINUTES = 1;
/** 脚本文件大小上限（保存与执行双侧校验）。 */
export const SCRIPT_PROBE_MAX_FILE_BYTES = 256 * 1024;

/**
 * 排查触发的 OpenRun 入参（V243）：signal.kind='CHECK' 标记不参与合并与空闲队尾探测、
 * onAdmitted 准入回调拿「落 USER 消息后、长执行前」的结论（两者均为内部构造，
 * REST 请求体不可指定）。kind 已是 OpenRunSignal 的成员，这里只收窄语义。
 */
export interface DiagnosisOpenRunInput extends Omit<OpenRunInput, 'signal' | 'onAdmitted'> {
  signal: OpenRunInput['signal'] & { kind: 'CHECK' };
  /** 准入回调：直跑在进入长执行前、入队/插队在队列提交并启动消费后各调用一次。 */
  onAdmitted?: (sessionId: number) => void;
}

/** 哨兵停用通知（WATCHER_DISABLED），装配层适配运维 IM 推送。 */
export interface WatcherDisableNotifier {
  notifyWatcherDisabled(input: {
    userId: number;
    watcherId: number;
    watcherName: string;
    failures: number;
    /** 自动停用阈值（V243）；null=旧口径无阈值（契约兼容保留）。 */
    threshold: number | null;
    /** 排查会话 id：准入成功带会话（运维推送可点击跳转），失败/超时为 null。 */
    sessionId: number | null;
    /** 排查会话未能启动的原因；成功准入为 null。 */
    checkError: string | null;
  }): Promise<void>;
}

/** 复用指针预检用的最小会话形状（装配传 sessionService.getSession，结构兼容即可）。 */
export interface WatcherSessionLookup {
  id?: number;
  userId: number;
  /** 非空表示共享工作区会话；一期不支持绑定信号哨兵。 */
  sharedWorkspaceId?: number | null;
  sessionType?: string | null;
  executionMode?: string | null;
  agentId?: number | null;
  /** 会话状态：ARCHIVED 的会话在任务面板「已归档」专区，用户侧看不到活动。 */
  status?: string | null;
}

export interface WatcherServiceDeps {
  watcherRepo: MysqlSignalWatcherRepository;
  checkRepo: MysqlSignalCheckRepository;
  cipher: SignalSecretCipher;
  openRun: OpenRunService;
  disableNotifier?: WatcherDisableNotifier | null;
  /**
   * Agent 名称查询（V243 排查提示词用）：可选，未装配（单测）时提示词回退 agentId。
   * 生产装配传与 openRun 同源的 agentLookup（只需 findById → {id, name}）。
   */
  agentLookup?: { findById(id: number): Promise<{ id?: number; name?: string | null } | null> } | null;
  /**
   * 会话读取（复用指针有效性预检用；装配传 sessionService.getSession）。
   * 生产实现在会话不存在时抛 BusinessException(SESSION_NOT_FOUND) 而非返回 null，
   * isReusableSession 已自行兜住该异常，这里不要求调用方改写抛异常语义。
   */
  getSession: (id: number) => Promise<WatcherSessionLookup | null>;
  /** 探针执行器（测试可注入假实现）。 */
  probe?: { execute: typeof executeProbe };
  /**
   * 脚本探针执行器（测试可注入假实现）。生产缺省走 executeScriptProbe。
   * host 模式，以及未装配容器桥时，走这条。
   */
  scriptProbe?: { execute: typeof executeScriptProbe };
  /**
   * Docker 模式脚本探针桥。enabledFor 为真时在属主容器内执行，失败不回退宿主。
   * 未装配（单测、无容器运行时）时始终走 scriptProbe。
   */
  containerScriptProbe?: ContainerScriptProbe;
  /**
   * 脚本存储根（V189）：`{workspaceRoot}/{userId}/projects`。装配层传
   * `(userId) => resolve(cfg.app.harness.workspaceRoot, String(userId), 'projects')`。
   * 仅 SCRIPT 哨兵的保存校验与执行解析使用；未装配而创建脚本哨兵时显式报错（不静默）。
   */
  scriptProjectsRoot?: (userId: number) => string;
  /**
   * 脚本执行 HOME（V189）：属主运行时目录（装配传 runtimeDataResolver.resolveUserHomeDir，
   * 可为 null=运行时目录未启用时不设 HOME）。白名单 env 的一部分，绝不透传后端进程全量 env。
   */
  scriptUserHome?: (userId: number) => string | null;
  /**
   * 凭据占位符解析（2026-11-06 方案 D6，可选）：头值里的 {{MAO_TOKEN}} / {{ECP_TOKEN}}
   * 在 runCheck / test 执行探针前按属主身份现取有效 token。缺省（未装配）时占位符
   * 字面量直发——装配遗漏不能静默，resolveProbeHeaders 会在确有占位符时打告警。
   * 脚本探针的 MAO_TOKEN / ECP_TOKEN 注入也复用本实例（buildScriptProbeEnv）。
   */
  credentialResolver?: WatcherCredentialResolver | null;
  /**
   * 脚本探针凭据注入（2026-11-20 起，与 agent shell 工具同注入面；全部可选，缺省时
   * 脚本 env 只含基础白名单，行为与旧版一致）。与头占位符不同，脚本 env 注入是平台
   * 行为而非用户显式配置，providers 未装配属正常缺省，不打告警。单项解析失败由
   * buildScriptProbeEnv 告警跳过，探针照常执行（与 resolveProbeHeaders D2/D3 同口径）。
   */
  /** GIT_TOKEN_*：按哨兵绑定 Agent 的允许域交集解析（装配传 gitTokenResolver.resolveForAgent）。 */
  gitTokenProvider?: (userId: number, agentId: number | null) => Promise<Record<string, string>>;
  /** 三级环境变量（装配传 envVariableService.resolveForSession，workspaceKey=哨兵脚本项目根）。 */
  envVarsProvider?: (userId: number, workspaceKey: string | null) => Promise<Record<string, string>>;
  /** Lark CLI 凭据（装配传 larkUatInjector.injectForUser）。 */
  larkUatProvider?: (userId: number) => Promise<{ appId: string; uat: string } | null>;
  /** 站点地址（装配传 settingService.getSiteBaseUrl），注入 MAO_BASE_URL。 */
  baseUrlProvider?: () => Promise<string | null>;
  /** 单次触发等待上限 ms（测试可注入短值；缺省 WATCHER_TRIGGER_TIMEOUT_MS）。 */
  triggerTimeoutMs?: number;
}

/** 新建 / 编辑的入参（请求头与 body 为明文，服务层负责加密）。 */
export interface WatcherInput {
  name: string;
  agentId: number;
  url: string;
  method: string;
  /** 可选：undefined=请求头键未下发（复制时=沿用源行解密值），null=显式清空。 */
  headers?: Record<string, string> | null;
  /** 可选：undefined=请求体键未下发（复制时=沿用源行），null=显式清空。 */
  body?: string | null;
  intervalMinutes: number;
  compareMode: string;
  jsonPath: string | null;
  promptTemplate: string;
  /** 触发方式（原始字符串，normalizeInput 白名单校验）；缺省=NEW_SESSION。 */
  triggerMode?: string;
  /**
   * 忙时行为（V244，原始字符串）：undefined=未下发（新建落 QUEUE，编辑沿用库值），
   * QUEUE/INTERRUPT（大小写不敏感，normalizeInput 白名单校验）。NEW_SESSION 显式 INTERRUPT 拒绝。
   */
  busyMode?: string;
  /**
   * 指定执行会话 id（仅 SPECIFIED_SESSION 模式消费）：undefined=未下发（编辑沿用库值），
   * null=显式清空，正整数=指定。非指定模式时由 normalizeInput 单侧归空（防双字段语义漂移）。
   */
  specifiedSessionId?: number | null;
  /** 探针类型（V189，原始字符串）：缺省=HTTP。 */
  probeType?: string;
  /** 脚本路径（V189，仅 SCRIPT）：undefined=未下发（编辑沿用库值），null/string=显式下发。 */
  scriptPath?: string | null;
  /** 脚本超时秒数（V189，仅 SCRIPT）：undefined=未下发，null=回到默认 60s。 */
  scriptTimeoutSeconds?: number | null;
  /**
   * 连续失败自动停用阈值（V243）：undefined=未下发（编辑沿用库值），null=显式关闭，
   * 正整数=开启。范围校验（1~100）在 normalizeInput。
   */
  autoPauseThreshold?: number | null;
  /** 复制源哨兵 id（仅 create 生效）：敏感请求头与 body 从源行解密继承。 */
  copyFrom?: number | null;
}

/** 列表 / 详情回显视图（敏感值打码）。 */
export interface SignalWatcherView {
  id: number;
  name: string;
  agentId: number;
  url: string;
  method: string;
  headers: Record<string, string>;
  hasBody: boolean;
  bodyLength: number;
  intervalMinutes: number;
  compareMode: SignalCompareMode;
  jsonPath: string | null;
  promptTemplate: string;
  /** 探针类型（V189）：HTTP / SCRIPT。 */
  probeType: SignalProbeType;
  /** 脚本路径（仅 SCRIPT）：项目工作区内相对路径 `<slug>/<子路径>`。 */
  scriptPath: string | null;
  /** 脚本超时秒数（仅 SCRIPT；null=默认 60）。 */
  scriptTimeoutSeconds: number | null;
  status: SignalWatcherStatus;
  lastValueHash: string | null;
  lastCheckedAt: string | null;
  lastChangedAt: string | null;
  consecutiveFailures: number;
  triggerMode: SignalTriggerMode;
  /** 忙时行为（V244）：QUEUE=排队（默认）/ INTERRUPT=插队纠偏；NEW_SESSION 恒为 QUEUE。 */
  busyMode: SignalBusyMode;
  /** REUSE_SESSION 模式当前复用的会话 id（只读展示；指针系统维护，不接受提交）。 */
  reuseSessionId: number | null;
  /** SPECIFIED_SESSION 模式的执行会话 id（只读展示；保存时已校验归属）。 */
  specifiedSessionId: number | null;
  /** 连续失败自动停用阈值（V243）：null=关闭（不展示或显示「不自动暂停」）。 */
  autoPauseThreshold: number | null;
  /**
   * 上次判定内容片段（透出供失败行「上次正常值」用；失败不覆盖它，见 D4）。
   * 注：此处是 watcher 行的「当前最新值」，不是某一历史 check 行的旧值。
   */
  lastValueSnippet: string | null;
  /** 上次那次变化的旧/新值（V184）：列表卡一句「上次变化」的数据源。 */
  lastChangeOldSnippet: string | null;
  lastChangeNewSnippet: string | null;
  createdAt: string | null;
}

/** 管理后台详情视图：用户侧脱敏视图 + 属主 id（管理员跨用户查看）。 */
export interface SignalWatcherAdminView extends SignalWatcherView {
  userId: number;
}

export interface WatcherTestResult {
  httpStatus: number | null;
  /** 脚本探针的退出码（V189）；HTTP 探针恒 null。 */
  exitCode: number | null;
  durationMs: number;
  valueHash: string | null;
  parseOk: boolean;
  sample: string;
  error: string | null;
}

/**
 * 影响判定值的字段（决策 9：编辑这些字段要重置基线）。
 * 收窄成显式字段联合而非 keyof WatcherInput：WatcherInput 还含 triggerMode/copyFrom
 * 等归一化产物里没有对应键的字段，用 keyof 索引 normalized 会退化成 any。
 * V189：probeType / scriptPath 影响判定值（换探针或换脚本 = 换判定对象）；
 * scriptTimeoutSeconds 不影响（不改变判定值本身），不重置基线。
 */
type BaselineAffectingField = 'url' | 'method' | 'headers' | 'body' | 'compareMode' | 'jsonPath' | 'probeType' | 'scriptPath';
const AFFECTS_BASELINE: ReadonlyArray<BaselineAffectingField> = ['url', 'method', 'headers', 'body', 'compareMode', 'jsonPath', 'probeType', 'scriptPath'];

export class WatcherService {
  constructor(private readonly deps: WatcherServiceDeps) {}

  // ── 用户级 CRUD ────────────────────────────────────────────────────────────

  async list(userId: number): Promise<SignalWatcherView[]> {
    const rows = await this.deps.watcherRepo.listByUser(userId);
    return rows.map((row) => this.toView(row));
  }

  async listBySession(userId: number, sessionId: number): Promise<SignalWatcherView[]> {
    const rows = typeof this.deps.watcherRepo.listByUserAndSession === 'function'
      ? await this.deps.watcherRepo.listByUserAndSession(userId, sessionId)
      : (await this.deps.watcherRepo.listByUser(userId)).filter(
          (row) => row.specifiedSessionId === sessionId || row.reuseSessionId === sessionId,
        );
    return rows.map((row) => this.toView(row));
  }

  async get(userId: number, id: number): Promise<SignalWatcherView> {
    const row = await this.requireOwned(userId, id);
    return this.toView(row);
  }

  async create(userId: number, input: WatcherInput): Promise<SignalWatcherView> {
    // 复制（copyFrom）：敏感请求头与 body 从源行解密继承。必须在 normalizeInput 之前——
    // create 原首行即 normalizeInput，POST 缺 body 会先抛「POST 方法必须填写请求体」，
    // 写在 normalize 之后的继承逻辑够不着（技术方案 2026-10-27 §3.6.3）。
    let effective = input;
    let legacyHeaderValues: ReadonlySet<string> | undefined;
    if (input.copyFrom != null) {
      const inherited = await this.applyCopyInheritance(userId, input);
      effective = inherited.input;
      legacyHeaderValues = inherited.legacyHeaderValues;
    }
    const normalized = this.normalizeInput(effective, legacyHeaderValues);
    // 脚本哨兵：保存时校验脚本文件存在/可读/大小/属主边界（执行时还会再验一次，防 TOCTOU）。
    // 绝对路径入参在落库前归一化为相对 <slug>/<子路径>，DB 契约保持不变。
    if (normalized.probeType === 'SCRIPT') {
      const absolute = await this.validateScriptFile(userId, normalized.scriptPath);
      normalized.scriptPath = this.toStoredScriptPath(userId, normalized.scriptPath, absolute);
    }
    // 指定会话：保存时校验（错误前置到表单，避免「保存成功但永远不触发」的静默故障）。
    if (normalized.triggerMode === 'SPECIFIED_SESSION') {
      await this.assertSpecifiedSession(userId, normalized.specifiedSessionId, normalized.agentId);
    }
    const id = await this.deps.watcherRepo.insert({
      userId,
      agentId: normalized.agentId,
      name: normalized.name,
      url: normalized.url,
      method: normalized.method,
      headersJson: this.encryptHeaders(normalized.headers),
      body: this.encryptBody(normalized.body),
      intervalMinutes: normalized.intervalMinutes,
      compareMode: normalized.compareMode,
      jsonPath: normalized.jsonPath,
      promptTemplate: normalized.promptTemplate,
      probeType: normalized.probeType,
      scriptPath: normalized.scriptPath,
      scriptTimeoutSeconds: normalized.scriptTimeoutSeconds,
      status: 'ACTIVE',
      lastValueHash: null,
      lastValueSnippet: null,
      lastChangeOldSnippet: null,
      lastChangeNewSnippet: null,
      lastCheckedAt: null,
      lastChangedAt: null,
      consecutiveFailures: 0,
      // 复用指针永远从空开始：复制不继承源哨兵的指针（模型 B：每个哨兵复用自己的会话，
      // 副本首次触发时自建），用户也不能通过提交 reuseSessionId 指定（路由层不解析）。
      triggerMode: normalized.triggerMode,
      reuseSessionId: null,
      // 指定会话随归一化值落库（非指定模式 normalizeInput 已归空；指定模式上方已校验）。
      specifiedSessionId: normalized.specifiedSessionId,
      // 忙时行为（V244）：新建缺省 QUEUE；NEW_SESSION 已由 normalizeInput 拒绝 INTERRUPT。
      busyMode: normalized.busyMode ?? 'QUEUE',
      // 自动停用阈值（V243）：新建缺省 NULL=关闭（normalizeInput 校验后的值）。
      autoPauseThreshold: normalized.autoPauseThreshold ?? null,
    });
    return this.get(userId, id);
  }

  async update(userId: number, id: number, input: Partial<WatcherInput>): Promise<SignalWatcherView> {
    const existing = await this.requireOwned(userId, id);
    // 敏感请求头「留空不修改」：回显打码值原样回传时（非前端来源的调用），用库内原值替换，
    // 而不是把掩码当真实凭据落库（否则每次轮询都会发出 Authorization: ******）。
    const storedHeaders = this.decryptHeaders(existing.headersJson);
    const headers = input.headers !== undefined
      ? this.restoreMaskedHeaders(input.headers, storedHeaders)
      : storedHeaders;
    // 存量字面量豁免（review round 1）：库内已存的旧值随编辑回传（未修改行 / 掩码行还原）
    // 或未下发 headers 时沿用，不应被新 D4 校验卡死——否则含 `{{...}}` 字面量的存量哨兵
    // 连改名都做不到。豁免按「值精确等于任一库内存量值」判定，新填写的值不受豁免。
    const legacyHeaderValues = new Set(Object.values(storedHeaders));
    const merged: WatcherInput = {
      name: input.name ?? existing.name,
      agentId: input.agentId ?? existing.agentId,
      url: input.url ?? existing.url,
      method: input.method ?? existing.method,
      headers,
      body: input.body !== undefined ? input.body : this.decryptBody(existing.body),
      intervalMinutes: input.intervalMinutes ?? existing.intervalMinutes,
      compareMode: input.compareMode ?? existing.compareMode,
      jsonPath: input.jsonPath !== undefined ? input.jsonPath : existing.jsonPath,
      promptTemplate: input.promptTemplate ?? existing.promptTemplate,
      triggerMode: input.triggerMode ?? existing.triggerMode,
      // 忙时行为（V244）：只透传本次显式下发值，不并库值——normalizeInput 要靠它区分
      // 「显式 INTERRUPT」与「未下发沿用」；未下发时下方 patch 按最终 triggerMode 兜底。
      busyMode: input.busyMode,
      // 指定会话三态合并（与 scriptPath 同口径）：未下发沿用库值，显式下发（含 null）才覆盖。
      // 非指定模式由 normalizeInput 单侧归空；指定模式在 normalize 后统一校验（含 agentId 变更场景）。
      specifiedSessionId: input.specifiedSessionId !== undefined ? input.specifiedSessionId : existing.specifiedSessionId ?? null,
      // V189 三键与 headers 同口径：未下发沿用库值，显式下发（含 null）才覆盖
      probeType: input.probeType ?? existing.probeType,
      scriptPath: input.scriptPath !== undefined ? input.scriptPath : existing.scriptPath,
      scriptTimeoutSeconds: input.scriptTimeoutSeconds !== undefined ? input.scriptTimeoutSeconds : existing.scriptTimeoutSeconds,
      // 自动停用阈值（V243）三态合并：未下发沿用库值，显式下发（含 null）才覆盖
      autoPauseThreshold: input.autoPauseThreshold !== undefined ? input.autoPauseThreshold : existing.autoPauseThreshold,
    };
    const normalized = this.normalizeInput(merged, legacyHeaderValues);
    // 脚本哨兵：编辑后仍需脚本文件校验（路径可能被改、文件可能已删）；绝对路径同样归一化后落库。
    if (normalized.probeType === 'SCRIPT') {
      const absolute = await this.validateScriptFile(userId, normalized.scriptPath);
      normalized.scriptPath = this.toStoredScriptPath(userId, normalized.scriptPath, absolute);
    }
    // 指定会话：以归一化后的 agentId 校验合并值。改 agentId 且未重选时库值必然不匹配新 Agent，
    // 严格报错让用户一次改对（不静默清列降级——那会变成另一个看不懂的「必须选择执行会话」）。
    if (normalized.triggerMode === 'SPECIFIED_SESSION') {
      await this.assertSpecifiedSession(userId, normalized.specifiedSessionId, normalized.agentId);
    }
    // 基线重置判定用「本次实际生效的值」而非原始入参：normalizeInput 会把
    // method/compareMode 转大写、jsonPath 去首尾空白、url 规范化（主机转小写），
    // 落库值与库内一致、存储内容零变化，拿原始入参（'get' / ' data.price '）与库内
    // 归一化值比较会误判「判定字段变化」而清掉基线，把两次编辑之间目标发生的真实
    // 变化静默吞掉。headers 口径与入参对齐（键名小写归一 + 排序），且只在入参真的
    // 下发了 headers 时才覆盖。
    const effectiveHeaders = input.headers === undefined ? undefined : canonicalHeaders(headers);
    const resetBaseline = AFFECTS_BASELINE.some((field) => {
      const next = field === 'headers' ? effectiveHeaders : normalized[field];
      return next !== undefined && JSON.stringify(next) !== JSON.stringify(existingRaw(existing, field, this));
    });
    const patch: Partial<SignalWatcher> = {
      agentId: normalized.agentId,
      name: normalized.name,
      url: normalized.url,
      method: normalized.method,
      headersJson: this.encryptHeaders(normalized.headers),
      body: this.encryptBody(normalized.body),
      intervalMinutes: normalized.intervalMinutes,
      compareMode: normalized.compareMode,
      jsonPath: normalized.jsonPath,
      promptTemplate: normalized.promptTemplate,
      probeType: normalized.probeType,
      scriptPath: normalized.scriptPath,
      scriptTimeoutSeconds: normalized.scriptTimeoutSeconds,
      triggerMode: normalized.triggerMode,
      // 忙时行为（V244）：显式下发才覆盖；未下发沿用库值，但切到 NEW_SESSION 时自动归 QUEUE。
      busyMode: normalized.busyMode
        ?? (normalized.triggerMode === 'NEW_SESSION' ? 'QUEUE' : existing.busyMode ?? 'QUEUE'),
      // 复用指针维护（D8 模型 B：指针系统维护，用户不选会话）：
      // - 切出复用模式（含从复用切到新建）→ 清指针；「REUSE → NEW → REUSE」往返即手动重置入口；
      // - agentId 变更 → 旧指针指向的会话属于旧 Agent，openRun 会以「只能触发该会话所属的
      //   Agent」拒绝；清指针让下次触发自建，不进连败停用。
      reuseSessionId: normalized.triggerMode === 'REUSE_SESSION' && normalized.agentId === existing.agentId
        ? existing.reuseSessionId ?? null
        : null,
      // 指定会话随归一化值写回：非指定模式恒 null（切模式即自动清列），指定模式为已校验值。
      specifiedSessionId: normalized.specifiedSessionId,
      // 自动停用阈值（V243）：显式下发（含 null）才覆盖，未下发沿用库值。
      autoPauseThreshold: normalized.autoPauseThreshold !== undefined
        ? normalized.autoPauseThreshold
        : existing.autoPauseThreshold,
    };
    if (resetBaseline) {
      patch.lastValueHash = null;
      patch.lastValueSnippet = null;
      patch.lastChangeOldSnippet = null;
      patch.lastChangeNewSnippet = null;
      patch.lastChangedAt = null;
      // 失败退避会把 last_checked_at 写成未来时刻。只清哈希不清这个时刻，
      // 改完判定字段后 listDue 仍要等完退避（日更最长约 17 天）才重建基线。
      patch.lastCheckedAt = null;
    }
    await this.deps.watcherRepo.update(id, userId, patch);
    return this.get(userId, id);
  }

  async remove(userId: number, id: number): Promise<void> {
    await this.requireOwned(userId, id);
    // 级联删轮询记录；已产生的会话不删（决策 12）
    await this.deps.checkRepo.deleteByWatcher(id);
    await this.deps.watcherRepo.delete(id, userId);
  }

  /**
   * 启停：ACTIVE ↔ PAUSED 手动互切；DISABLED → ACTIVE 时清零失败并重置基线。
   * DISABLED 是系统终态，不可由用户直接设置（入参类型已收窄，此处兜底防 as-never 调用）。
   *
   * 重新启用必须清掉 last_checked_at：第 5 次失败的退避会把它写成未来
   * （间隔 × 16），listDue 还要再等一个间隔才会到期。日更哨兵修复后启用，
   * 最长约 17 天不轮询。PAUSED → ACTIVE 时只在该时刻仍处于未来才清。
   */
  async setStatus(userId: number, id: number, status: 'ACTIVE' | 'PAUSED'): Promise<SignalWatcherView> {
    if (status !== 'ACTIVE' && status !== 'PAUSED') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'status 仅支持 ACTIVE/PAUSED');
    }
    const existing = await this.requireOwned(userId, id);
    const patch: Partial<SignalWatcher> = { status };
    if (status === 'ACTIVE' && existing.status === 'DISABLED') {
      patch.consecutiveFailures = 0;
      patch.lastValueHash = null;
      patch.lastValueSnippet = null;
      patch.lastChangeOldSnippet = null;
      patch.lastChangeNewSnippet = null;
      patch.lastChangedAt = null;
      patch.lastCheckedAt = null;
    } else if (status === 'ACTIVE' && existing.status === 'PAUSED' && isFutureCheckedAt(existing.lastCheckedAt)) {
      patch.lastCheckedAt = null;
    }
    await this.deps.watcherRepo.update(id, userId, patch);
    return this.get(userId, id);
  }

  async listChecks(userId: number, id: number, page: number, size: number): Promise<{ rows: SignalWatcherCheck[]; total: number }> {
    await this.requireOwned(userId, id);
    const [rows, total] = await Promise.all([
      this.deps.checkRepo.listByWatcher(id, page, size),
      this.deps.checkRepo.countByWatcher(id),
    ]);
    return { rows, total };
  }

  // ── 管理后台（只读，跨用户）────────────────────────────────────────────────

  /**
   * 管理员查看任意哨兵详情。
   * 脱敏口径与用户侧一致：敏感请求头打码、body 只回「是否配置 + 长度」，不下发明文。
   */
  async getForAdmin(id: number): Promise<SignalWatcherAdminView> {
    const row = await this.requireExisting(id);
    return { ...this.toView(row), userId: row.userId };
  }

  /** 管理员查看任意哨兵的轮询记录（分页，字段与用户侧一致）。 */
  async listChecksForAdmin(
    id: number,
    page: number,
    size: number,
  ): Promise<{ rows: SignalWatcherCheck[]; total: number }> {
    await this.requireExisting(id);
    const [rows, total] = await Promise.all([
      this.deps.checkRepo.listByWatcher(id, page, size),
      this.deps.checkRepo.countByWatcher(id),
    ]);
    return { rows, total };
  }

  /** 立即执行一次探针并返回判定预览：不触发、不写库。 */
  async test(userId: number, id: number): Promise<WatcherTestResult> {
    const watcher = await this.requireOwned(userId, id);
    // 占位符解析与调度轮询同口径（方案 §8.4）：「立即测试」看到的必须与 runCheck 一致，
    // 否则「测试通过但轮询一直 401」会变成新的排查成本。resolveProbeHeaders 不抛错
    // （resolver 异常按 D2 跳对应头），失败只丢凭据头、探针照常执行。
    let result: ProbeResult;
    let exitCode: number | null = null;
    if (watcher.probeType === 'SCRIPT') {
      // 路径校验失败（文件被删等）以 BusinessException 上抛 → 路由层 400，测试弹窗直接可读
      const absolute = await this.resolveScriptForExecution(watcher.userId, watcher.scriptPath);
      let scriptResult: ScriptProbeResult;
      try {
        scriptResult = await this.executeOwnedScript(watcher, absolute);
      } catch (e) {
        if (e instanceof ScriptProbeInfrastructureError) {
          return { httpStatus: null, exitCode: null, durationMs: 0, valueHash: null, parseOk: false, sample: '', error: e.message };
        }
        throw e;
      }
      exitCode = scriptResult.exitCode;
      result = scriptProbeResultToProbeResult(scriptResult);
      if (!result.ok) {
        return { httpStatus: null, exitCode, durationMs: result.durationMs, valueHash: null, parseOk: false, sample: '', error: result.error ?? '探针失败' };
      }
    } else {
      const headers = await resolveProbeHeaders(
        this.decryptHeadersStrict(watcher.headersJson),
        watcher.userId,
        this.deps.credentialResolver,
      );
      const body = this.decryptBodyStrict(watcher.body);
      const probe = this.deps.probe ?? { execute: executeProbe };
      result = await probe.execute({
        url: watcher.url,
        method: watcher.method,
        headers,
        body,
      });
      if (!result.ok) {
        return {
          httpStatus: result.httpStatus,
          exitCode: null,
          durationMs: result.durationMs,
          valueHash: null,
          parseOk: false,
          sample: '',
          error: result.error ?? '探针失败',
        };
      }
    }
    let valueHash: string | null = null;
    let parseOk = true;
    let error: string | null = null;
    try {
      valueHash = computeValueHash({
        compareMode: watcher.compareMode,
        httpStatus: result.httpStatus,
        bodyBytes: result.bodyBytes,
        body: result.body,
        jsonPath: watcher.jsonPath,
      });
    } catch (e) {
      parseOk = false;
      error = e instanceof ProbeValueError ? e.message : '判定值计算失败';
    }
    // 样本长度按探针类型分流：HTTP=响应体前 200 字（既有口径），SCRIPT=stdout 前 500 字（§4 步骤 4.2）
    const sampleChars = watcher.probeType === 'SCRIPT' ? SCRIPT_PROBE_TEST_SAMPLE_CHARS : WATCHER_TEST_SAMPLE_CHARS;
    return {
      httpStatus: result.httpStatus,
      exitCode,
      durationMs: result.durationMs,
      valueHash,
      parseOk,
      sample: (result.body ?? '').slice(0, sampleChars),
      error,
    };
  }

  // ── 轮询执行（调度器回调）────────────────────────────────────────────────

  /**
   * 单次轮询主流程（技术方案 §5.6）。任何异常都不得向上抛出——调度器只负责
   * 单飞与线程池，失败必须落成 check 行 + 失败计数，否则哨兵会卡在到期状态反复重试。
   */
  async runCheck(watcherId: number): Promise<void> {
    const watcher = await this.deps.watcherRepo.findById(watcherId);
    // 行已删 / 已被并发停用：直接返回，不写 check
    if (watcher == null || watcher.id == null || watcher.status !== 'ACTIVE') return;

    // 探针执行按类型分流（V189）：HTTP 走既有解密/占位符/URL 校验链路；
    // SCRIPT 走脚本路径属主校验 + bash 执行。两条分支产出同一 ProbeResult 形状，
    // 判定 / 记录 / 触发的尾段完全共享。
    let result: ProbeResult;
    let exitCode: number | null = null;
    if (watcher.probeType === 'SCRIPT') {
      try {
        // 路径校验失败（文件被删等）记一次失败走既有退避，不上抛
        const absolute = await this.resolveScriptForExecution(watcher.userId, watcher.scriptPath);
        const scriptResult = await this.executeOwnedScript(watcher, absolute);
        exitCode = scriptResult.exitCode;
        result = scriptProbeResultToProbeResult(scriptResult);
      } catch (e) {
        if (e instanceof ScriptProbeInfrastructureError) {
          await this.recordInfrastructure(watcher, e);
          return;
        }
        await this.recordFailure(watcher, e, null, null, null, null);
        return;
      }
    } else {
      let headers: Record<string, string>;
      let body: string | null;
      try {
        headers = this.decryptHeadersStrict(watcher.headersJson);
        body = this.decryptBodyStrict(watcher.body);
        assertProbeUrl(watcher.url);
      } catch (e) {
        await this.recordFailure(watcher, e);
        return;
      }

      // 凭据占位符解析（2026-11-06 方案 §5.1.3）：解密之后、executeProbe 之前替换。
      // 解析失败只跳对应头（D2/D3），不能把整轮探针判失败——「需要用户重新登录」不是
      // 「目标服务故障」，计连败会把哨兵误停用。resolveProbeHeaders 契约上不抛错，
      // 这里单独兜住防将来改动破坏契约后异常冒泡出 runCheck（调度器要求任何异常不上抛）。
      try {
        headers = await resolveProbeHeaders(headers, watcher.userId, this.deps.credentialResolver);
      } catch (e) {
        harnessLog('warn', `[signal] resolve probe headers failed unexpectedly, keep headers unresolved, watcherId=${watcher.id}: ${errorMessage(e)}`);
      }

      const probe = this.deps.probe ?? { execute: executeProbe };
      try {
        result = await probe.execute({ url: watcher.url, method: watcher.method, headers, body });
      } catch (e) {
        await this.recordFailure(watcher, e);
        return;
      }
    }

    if (!result.ok) {
      await this.recordFailure(watcher, new Error(result.error ?? '探针失败'), result.httpStatus, result.durationMs, null, exitCode);
      return;
    }

    // 3xx 不跟随重定向且不返回响应体：STATUS_CODE 模式按状态码正常判定；
    // HASH / JSON_FIELD 没有可判定正文，沿用「重定向未跟随」失败口径。
    if (
      result.httpStatus != null && result.httpStatus >= 300 && result.httpStatus < 400
      && watcher.compareMode !== 'STATUS_CODE'
    ) {
      await this.recordFailure(watcher, new Error('重定向未跟随'), result.httpStatus, result.durationMs, null, exitCode);
      return;
    }

    const checkId = await this.deps.checkRepo.insert({
      watcherId: watcher.id,
      httpStatus: result.httpStatus,
      exitCode,
      valueHash: null,
      oldValueSnippet: null,
      newValueSnippet: null,
      changed: 0,
      triggeredSessionId: null,
      error: null,
      durationMs: result.durationMs,
      warning: null,
    });

    let valueHash: string;
    let newText: string;
    try {
      valueHash = computeValueHash({
        compareMode: watcher.compareMode,
        httpStatus: result.httpStatus,
        bodyBytes: result.bodyBytes,
        body: result.body,
        jsonPath: watcher.jsonPath,
      });
      newText = valueTextForDiff({
        compareMode: watcher.compareMode,
        httpStatus: result.httpStatus,
        bodyBytes: result.bodyBytes,
        body: result.body,
        jsonPath: watcher.jsonPath,
      });
    } catch (e) {
      // JSON 解析 / 路径提取失败：check 行已落，改为失败口径（复用该行，不重复插行）
      await this.markCheckError(checkId, e);
      await this.recordFailure(watcher, e, result.httpStatus, result.durationMs, checkId);
      return;
    }

    // 本次判定所用的旧值：372 行那份快照（与 lastValueHash 比对的同一份），
    // **绝不用触发前复读的 fresh.lastValueSnippet**（473 行）——探针在途期间用户
    // 若编辑判定字段，复读值与「是否变化」的判定基准已不一致（§4.1）。
    const oldSnippet = watcher.lastValueSnippet == null ? null : truncateSnippet(watcher.lastValueSnippet);
    await this.deps.checkRepo.updateValue(checkId, {
      valueHash,
      oldValueSnippet: oldSnippet,
      newValueSnippet: truncateSnippet(newText),
    });

    // 首轮：只建基线不触发
    if (watcher.lastValueHash == null || watcher.lastValueHash === '') {
      await this.deps.watcherRepo.markChecked(watcher.id, {
        lastValueHash: valueHash,
        lastValueSnippet: newText,
        lastChangedAt: null,
        // 传本次读到的快照值：repo 只在「库内仍等于该值」时才清零，
        // 避免把探针在途期间并发累加的失败计数打回 0（BUG-N）
        consecutiveFailures: watcher.consecutiveFailures ?? 0,
        // 基线 CAS（BUG-15）：在途期间编辑判定字段会重置基线，此处只在库内仍是快照值（null）时回写
        expectedLastValueHash: watcher.lastValueHash,
      });
      return;
    }

    if (valueHash === watcher.lastValueHash) {
      await this.deps.watcherRepo.markChecked(watcher.id, {
        lastValueHash: valueHash,
        lastValueSnippet: newText,
        lastChangedAt: watcher.lastChangedAt,
        consecutiveFailures: watcher.consecutiveFailures ?? 0,
        // 基线 CAS（BUG-15）：oldSnippet 与判定基准都来自开头的快照，基线被重置就放弃回写
        expectedLastValueHash: watcher.lastValueHash,
      });
      return;
    }

    // 变化：先写 changed 标记，再判频次上限
    await this.deps.checkRepo.markChanged(checkId);
    const hourAgo = formatDateTime(Date.now() - 60 * 60 * 1000);
    const recentTriggers = await this.deps.checkRepo.countRecentTriggers(watcher.id, hourAgo);
    // 决策 7：超出频次上限仍照常触发（上限的目的是可见性，不是压制真实高频变化），
    // 仅在该次轮询记录上打 warning，不计 consecutive_failures、不停用。
    if (recentTriggers >= WATCHER_MAX_TRIGGERS_PER_HOUR) {
      await this.deps.checkRepo.markWarning(checkId, WATCHER_WARNING_TRIGGER_RATE_LIMITED);
    }

    // 触发前复读状态：探针在途可能挂了 10~15 秒，这期间用户可能暂停或行已被删。
    // 不再 ACTIVE 就只留 check 记录、不发起 Agent 运行（用户「先别跑了」必须被尊重）。
    const fresh = await this.deps.watcherRepo.findById(watcher.id);
    if (fresh == null || fresh.status !== 'ACTIVE') return;

    let sessionId: number | null = null;
    let failure: unknown = null;
    // 预检后实际使用的指针（null=本次新建）：指针回写判据用它，不用 fresh.reuseSessionId——
    // 后者在「指针刚被判失效并清库」时仍是旧 id，拿它判断会让新会话永不回写，
    // 复用模式在指针失效一次后退化成每次新建。
    let effectiveReuseId: number | null = null;
    let targetSessionId: number | null = null;
    const triggerStartedAt = Date.now();
    try {
      const prompt = renderWatcherPrompt(watcher.promptTemplate, {
        // {url} 占位符（V189）：脚本哨兵渲染脚本路径（判定对象），HTTP 哨兵渲染探测地址
        url: watcher.probeType === 'SCRIPT' ? (watcher.scriptPath ?? '') : watcher.url,
        name: watcher.name,
        diff: buildDiff({
          compareMode: watcher.compareMode,
          oldText: watcher.lastValueSnippet ?? '',
          newText,
          jsonPath: watcher.jsonPath,
        }),
      });
      // 触发目标会话按模式分流，读取源一律用上面复读的 fresh 行而非函数开头读的 watcher
      // ——探针在途 10~15 秒期间用户可能切 triggerMode / 清指针 / 改绑指定会话。
      // - REUSE_SESSION（技术方案 2026-10-27 §3.2.3）：指针失效清指针走新建，不计连败；
      // - SPECIFIED_SESSION（技术方案 2026-11-17 §4.3.6）：失效**不降级新建**，抛具体原因
      //   判触发失败计连败——静默改道会重新制造「触发结果用户不可感知」这个原始问题。
      if (fresh.triggerMode === 'REUSE_SESSION') {
        let reuseId = fresh.reuseSessionId;
        if (reuseId != null && !(await this.isReusableSession(watcher, reuseId))) {
          reuseId = null;
          await this.deps.watcherRepo.update(watcher.id!, watcher.userId, { reuseSessionId: null });
        }
        effectiveReuseId = reuseId;
        targetSessionId = reuseId;
      } else if (fresh.triggerMode === 'SPECIFIED_SESSION') {
        if (fresh.specifiedSessionId == null) {
          throw new BusinessException(ErrorCode.PARAM_INVALID, '指定会话模式未配置执行会话，请在设置中重新选择');
        }
        // 失效即失败：BusinessException 落入下方 catch → markCheckError + recordFailure 既有口径
        targetSessionId = fresh.specifiedSessionId;
        await this.assertSpecifiedSession(watcher.userId, fresh.specifiedSessionId, watcher.agentId);
      }
      // 本次实际触发时间（上海时间、秒精度）：合并排队消息时作为正文时间头，不用消费时间。
      const triggeredAt = formatDateTime(Date.now());
      const outcome = await this.runTrigger({
        userId: watcher.userId,
        agentId: watcher.agentId,
        message: prompt,
        source: 'SIGNAL',
        sessionId: targetSessionId, // null = 新建（NEW_SESSION 或复用模式首触）
        // 内部身份：让同一哨兵的相邻排队触发合并成一条交给 Agent（技术方案 2026-12-15）；
        // 忙时行为（V244）随身份传递，探针在途期间的编辑立即生效（与 triggerMode 同口径）。
        signal: { watcherId: watcher.id!, triggeredAt, busyMode: effectiveBusyMode(fresh) },
      });
      sessionId = outcome.sessionId;
      harnessLog(
        'info',
        `[signal] trigger ${outcome.queued ? 'queued' : 'started'} watcherId=${watcher.id} mode=${fresh.triggerMode} sessionId=${sessionId} elapsedMs=${Date.now() - triggerStartedAt}`,
      );
    } catch (e) {
      failure = e;
      harnessLog(
        'warn',
        `[signal] trigger failed watcherId=${watcher.id} targetSessionId=${targetSessionId ?? 'new'} elapsedMs=${Date.now() - triggerStartedAt}: ${errorMessage(e)}`,
      );
    }

    if (sessionId != null) {
      await this.deps.checkRepo.markTriggered(checkId, sessionId);
      // 复用模式指针回写：本次实际用的指针为空（首触，或指针刚被判失效清库）时，
      // 把新建的会话 id 落为指针，之后每次复用。回写失败只告警——
      // runCheck 的任何异常都不得向上抛出（调度器只负责单飞与线程池），且触发本身
      // 已成功，不能因指针回写失败改判失败口径。
      if (fresh.triggerMode === 'REUSE_SESSION' && effectiveReuseId == null) {
        try {
          await this.deps.watcherRepo.update(watcher.id!, watcher.userId, { reuseSessionId: sessionId });
        } catch (e) {
          console.warn(`[signal] failed to persist reuse session pointer, watcherId=${watcher.id}: ${errorMessage(e)}`);
        }
      }
      await this.deps.watcherRepo.markChecked(watcher.id, {
        lastValueHash: valueHash,
        lastValueSnippet: newText,
        lastChangeOldSnippet: oldSnippet,
        lastChangeNewSnippet: truncateSnippet(newText),
        lastChangedAt: formatDateTime(Date.now()),
        consecutiveFailures: watcher.consecutiveFailures ?? 0,
        // 基线 CAS（BUG-15）：触发期间判定字段被编辑（基线已重置）时不回写旧配置快照
        expectedLastValueHash: watcher.lastValueHash,
      });
      return;
    }

    // 触发失败（预算 BLOCK / Agent 停用 / 会话创建失败等）：计入连败并退避。
    // 预算 BLOCK 计入连败与 webhook-trigger.service.ts 同口径，防超限哨兵无限重试刷量。
    // 传 checkId 复用已落的行：该轮已 markChanged，若另起一行，用户会看到一条「变化」加一条
    // 「失败」两行自相矛盾的记录。同时把基线 hash 推进到本次读到的值——否则目标值不变时
    // 下一轮仍判为「变化」，每轮都重新发起一次 Agent 运行（退避期内重复触发 N 次）。
    // resetFailures 必须为 false：markChecked 默认在「库内值 == 传入快照」时把连败清零，
    // 紧接着 recordFailure 再 +1，连败会永远停在 1，到不了自动停用阈值。
    await this.markCheckError(checkId, failure);
    // 列表卡「上次变化」与 lastChangedAt 同义：只表示上一次成功触发。
    // 触发失败不改这两列，否则时间仍停在上次成功（或「从未」），内容却已换成这一轮。
    // 本轮新旧值留在 check 行上，抽屉「详情」在错误下附出。基线 hash 仍要推进，
    // 否则目标值不变时下一轮继续判为变化、反复发起 Agent。
    await this.deps.watcherRepo.markChecked(watcher.id, {
      lastValueHash: valueHash,
      lastValueSnippet: newText,
      lastChangedAt: watcher.lastChangedAt,
      consecutiveFailures: watcher.consecutiveFailures ?? 0,
      resetFailures: false,
      // 基线 CAS（BUG-15）：同上，基线被重置时放弃推进旧快照 hash
      expectedLastValueHash: watcher.lastValueHash,
    });
    await this.recordFailure(watcher, failure, result.httpStatus, result.durationMs, checkId);
  }

  // ── 内部 ─────────────────────────────────────────────────────────────────

  /**
   * 触发调用加等待上限：准入（含等会话锁）必须在有限时间内给出结论。
   * 超时抛普通 Error，走既有触发失败路径（markCheckError + 基线推进 + 计连败退避），
   * 同时让 runCheck 尽快返回、释放调度器的 inFlight 单飞标记。
   */
  private async runTrigger(input: OpenRunInput): Promise<OpenRunResult> {
    const timeoutMs = this.deps.triggerTimeoutMs ?? WATCHER_TRIGGER_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        this.deps.openRun.run(input),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`触发等待超时：${Math.round(timeoutMs / 1000)} 秒内未完成会话准入`));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer != null) clearTimeout(timer);
    }
  }

  /**
   * 按属主运行模式执行脚本。Docker 模式进容器；host 模式或未装配容器桥时在后端宿主执行。
   * 容器侧基础设施失败抛 ScriptProbeInfrastructureError，调用方不得改走宿主。
   */
  private async executeOwnedScript(watcher: SignalWatcher, absolute: string): Promise<ScriptProbeResult> {
    const { env, credentials } = await this.buildScriptProbeEnv(watcher);
    const request = {
      scriptPath: absolute,
      timeoutSeconds: watcher.scriptTimeoutSeconds ?? SCRIPT_PROBE_DEFAULT_TIMEOUT_SECONDS,
      env,
    };
    const bridge = this.deps.containerScriptProbe;
    if (bridge != null) {
      let docker = false;
      try {
        docker = await bridge.enabledFor(watcher.userId);
      } catch (e) {
        throw new ScriptProbeInfrastructureError(`运行模式判定失败：${errorMessage(e)}`);
      }
      if (docker) {
        return bridge.execute({ userId: watcher.userId, agentId: watcher.agentId, ...request, credentials });
      }
    }
    return (this.deps.scriptProbe ?? { execute: executeScriptProbe }).execute(request);
  }

  /**
   * 容器基础设施失败：写轮询记录并推进 last_checked_at，不增加连败、不停用。
   */
  private async recordInfrastructure(watcher: SignalWatcher, error: unknown): Promise<void> {
    if (watcher.id == null) return;
    const checkId = await this.deps.checkRepo.insert({
      watcherId: watcher.id,
      httpStatus: null,
      exitCode: null,
      valueHash: null,
      oldValueSnippet: null,
      newValueSnippet: null,
      changed: 0,
      triggeredSessionId: null,
      error: errorMessage(error).slice(0, 500),
      durationMs: null,
      warning: null,
    });
    const touched = await this.deps.watcherRepo.touchChecked(watcher.id);
    if (!touched) {
      await this.deps.checkRepo.remove(checkId).catch(() => undefined);
    }
  }

  /**
   * 记录一次失败：写 check 行（若尚无）+ 累加失败计数与退避 + 达阈值自动停用并通知。
   * `existingCheckId` 非 null 时复用该行（取值计算失败、触发失败：runCheck 已落盘并标记 error），
   * 为 null 时新建一行（探针本身失败的场景）。
   */
  private async recordFailure(
    watcher: SignalWatcher,
    error: unknown,
    httpStatus: number | null = null,
    durationMs: number | null = null,
    existingCheckId: number | null = null,
    exitCode: number | null = null,
  ): Promise<void> {
    if (watcher.id == null) return;
    const message = errorMessage(error);
    const checkId = existingCheckId ?? await this.deps.checkRepo.insert({
      watcherId: watcher.id,
      httpStatus,
      exitCode,
      valueHash: null,
      oldValueSnippet: null,
      newValueSnippet: null,
      changed: 0,
      triggeredSessionId: null,
      error: message.slice(0, 500),
      durationMs,
      warning: null,
    });
    const backoffMinutes = watcher.intervalMinutes * Math.min(2 ** watcher.consecutiveFailures, BACKOFF_MAX_FACTOR);
    const updated = await this.deps.watcherRepo.recordFailure(watcher.id, backoffMinutes);
    // 更新不到（行已被删 / 已非 ACTIVE）：删掉刚写的孤儿 check 行
    if (updated == null) {
      await this.deps.checkRepo.remove(checkId).catch(() => undefined);
      return;
    }
    // 停用转换（V243）：条件更新从 ACTIVE 置成 DISABLED 的那一次才触发排查会话与运维推送，
    // 天然一次——阈值关闭时 IF 恒取原值，返回行必为 ACTIVE，不会误入此分支。
    if (updated.status === 'DISABLED' && watcher.status === 'ACTIVE') {
      await this.onAutoDisabled(updated);
    }
  }

  private async markCheckError(checkId: number, error: unknown): Promise<void> {
    await this.deps.checkRepo.markError(checkId, errorMessage(error).slice(0, 500));
  }

  /**
   * 达阈值自动停用（V243）的收尾：沿用哨兵自己的会话目标发起一次排查会话，
   * 拿到准入结论后按消息通知开关推送 WATCHER_DISABLED（成功带会话 id，失败/超时带原因）。
   * 排查触发不占限流、不写 check 行、不动基线与失败计数；异常不上抛（调度器契约），
   * 启动失败不重试、不复活哨兵，原因进运维推送兜底。
   */
  private async onAutoDisabled(watcher: SignalWatcher): Promise<void> {
    if (watcher.id == null) return;
    let sessionId: number | null = null;
    let checkError: string | null = null;
    try {
      sessionId = await this.startDiagnosisSession(watcher);
    } catch (e) {
      checkError = errorMessage(e);
      harnessLog('warn', `[signal] diagnosis trigger failed watcherId=${watcher.id}: ${checkError}`);
    }
    try {
      await this.deps.disableNotifier?.notifyWatcherDisabled({
        userId: watcher.userId,
        watcherId: watcher.id,
        watcherName: watcher.name,
        failures: Number(watcher.consecutiveFailures ?? 0),
        threshold: watcher.autoPauseThreshold ?? null,
        sessionId,
        checkError,
      });
    } catch (e) {
      console.warn(`[signal] failed to notify watcher disabled, id=${watcher.id}: ${errorMessage(e)}`);
    }
  }

  /**
   * 发起排查会话（技术方案 2026-12-19 §4.1）：复用哨兵会话目标（NEW/REUSE/SPECIFIED）
   * 构造 source=SIGNAL 的检查触发。返回准入成功的会话 id；准入失败/超时抛异常。
   * 不等待整轮执行结束（fire-and-forget 的准入结论源，见 onAdmitted 包装）。
   */
  private async startDiagnosisSession(watcher: SignalWatcher): Promise<number> {
    // 停用后复读行（触发期间用户可能改配置）：会话目标与失败计数以库内最新值为准
    const fresh = await this.deps.watcherRepo.findById(watcher.id!);
    if (fresh == null) {
      throw new Error('哨兵已被删除，无法发起排查会话');
    }
    let targetSessionId: number | null = null;
    if (fresh.triggerMode === 'REUSE_SESSION') {
      let reuseId = fresh.reuseSessionId;
      if (reuseId != null && !(await this.isReusableSession(fresh, reuseId))) {
        // 指针失效清库按新建处理（与日常触发同口径），准入成功后回写新指针
        reuseId = null;
        await this.deps.watcherRepo.update(fresh.id!, fresh.userId, { reuseSessionId: null });
      }
      targetSessionId = reuseId;
    } else if (fresh.triggerMode === 'SPECIFIED_SESSION') {
      if (fresh.specifiedSessionId == null) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '指定会话模式未配置执行会话，排查会话未能启动');
      }
      // 指定会话失效不降级新建（与日常触发不静默改道同口径），直接判「未能启动」
      await this.assertSpecifiedSession(fresh.userId, fresh.specifiedSessionId, fresh.agentId);
      targetSessionId = fresh.specifiedSessionId;
    }
    const prompt = await this.renderDiagnosisPrompt(fresh);
    const triggeredAt = formatDateTime(Date.now());
    const conclusion = await this.runTriggerForAdmission({
      userId: fresh.userId,
      agentId: fresh.agentId,
      message: prompt,
      source: 'SIGNAL',
      sessionId: targetSessionId, // null = 新建（NEW_SESSION 或复用模式指针失效）
      // 内部身份带 kind：CHECK 排除在合并与空闲队尾探测之外（排查消息独立成条）；
      // 忙时行为（V244）同样随身份传递，排查触发沿用哨兵的忙时配置。
      signal: { watcherId: fresh.id!, triggeredAt, kind: 'CHECK', busyMode: effectiveBusyMode(fresh) },
      onAdmitted: (admittedSessionId: number) => {
        // 复用模式新建的排查会话回写指针（与日常触发同口径）；失败只告警不影响准入结论
        if (fresh.triggerMode === 'REUSE_SESSION' && targetSessionId == null) {
          this.deps.watcherRepo.update(fresh.id!, fresh.userId, { reuseSessionId: admittedSessionId })
            .catch((e: unknown) => console.warn(`[signal] failed to persist reuse session pointer after diagnosis, watcherId=${fresh.id}: ${errorMessage(e)}`));
        }
      },
    });
    return conclusion;
  }

  /**
   * 排查提示词（技术方案 2026-12-19 §4.2）：固定模板，不读取/不解密请求头与请求体明文。
   * 最近失败记录取 checkRepo 中 error 非空的行（时间倒序，含本轮），列表为空写「无历史失败记录」；
   * 总长受 OPEN_RUN_MESSAGE_MAX_LENGTH 约束，超限时按条截断。
   */
  private async renderDiagnosisPrompt(watcher: SignalWatcher): Promise<string> {
    const checks = await this.deps.checkRepo.listByWatcher(watcher.id!, 1, 10);
    const failures = checks.filter((c) => c.error != null);
    const agent = await this.deps.agentLookup?.findById(watcher.agentId).catch(() => null);
    const lines: string[] = [];
    for (const f of failures) {
      const code = f.httpStatus != null ? `HTTP ${f.httpStatus}` : f.exitCode != null ? `exit ${f.exitCode}` : '未知来源';
      lines.push(`- ${f.checkedAt ?? '未知时间'} / ${code} / ${(f.error ?? '').slice(0, 200)}`);
    }
    const failureList = lines.length > 0 ? lines.join('\n') : '- 无历史失败记录';
    const base = [
      `信号哨兵「${watcher.name}」连续失败 ${Number(watcher.consecutiveFailures ?? 0)} 次（自动停用阈值 ${watcher.autoPauseThreshold ?? '未配置'}），已自动停用，请排查原因并汇报。`,
      '',
      '哨兵信息：',
      `- ID：${watcher.id}`,
      `- Agent：${agent?.name ?? agent?.id ?? watcher.agentId}`,
      `- 探针：${watcher.probeType === 'SCRIPT' ? `脚本 ${watcher.scriptPath ?? '未知'}` : `${watcher.method} ${watcher.url}`}`,
      `- 轮询间隔：${watcher.intervalMinutes} 分钟`,
      '',
      '最近失败记录（时间 / 状态码或退出码 / 错误摘要）：',
      failureList,
      '',
      '请检查目标接口/脚本是否可达、鉴权或凭据是否过期、返回内容/脚本输出是否异常，给出原因判断和修复建议。不要自动修改哨兵配置或重新启用哨兵，等待用户决定。',
    ].join('\n');
    // 排查提示词超长按条截断失败记录而非报错（message 长度上限与开放触发同源）
    if (base.length <= OPEN_RUN_MESSAGE_MAX_LENGTH) return base;
    const trimmed = base.split('\n');
    const headCount = 9; // 模板固定行数（失败列表前）
    const tailCount = 2; // 模板固定行数（失败列表后空行 + 要求段）
    const budget = OPEN_RUN_MESSAGE_MAX_LENGTH - (base.length - failureList.length);
    const kept: string[] = [];
    let used = 0;
    for (const line of lines) {
      if (used + line.length + 1 > budget) break;
      kept.push(line);
      used += line.length + 1;
    }
    return [...trimmed.slice(0, headCount), ...(kept.length > 0 ? kept : ['- 失败记录过长已截断']), ...trimmed.slice(trimmed.length - tailCount)].join('\n');
  }

  /**
   * 排查触发的准入结论源（技术方案 2026-12-19 §4.1）：包装 runTrigger 的 60 秒上限，
   * 但结论来自 onAdmitted 回调而非 openRun 返回值——直跑路径 openRun.run 要等整轮
   * 执行完才 resolve，直接 await 它会卡满整轮；超时不判失败不重试，抛异常由
   * onAutoDisabled 按「未能启动」口径推送运维通知。
   */
  private async runTriggerForAdmission(input: DiagnosisOpenRunInput): Promise<number> {
    const timeoutMs = this.deps.triggerTimeoutMs ?? WATCHER_TRIGGER_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await new Promise<number>((resolve, reject) => {
        const wrapped: DiagnosisOpenRunInput = {
          ...input,
          onAdmitted: (sessionId: number) => {
            try {
              input.onAdmitted?.(sessionId);
            } catch (e) {
              console.warn(`[signal] onAdmitted callback failed: ${errorMessage(e)}`);
            }
            resolve(sessionId);
          },
        };
        // openRun 本身不许抛进 promise 链外层：异常/超时都只 reject 本 promise，执行继续在后台
        this.deps.openRun.run(wrapped).catch((e: unknown) => {
          // 已 resolve（准入成功）后执行阶段的异常不影响结论；未准入的异常按启动失败处理
          reject(e);
        });
        timer = setTimeout(() => {
          reject(new Error(`排查会话准入等待超时：${Math.round(timeoutMs / 1000)} 秒内未完成会话准入`));
        }, timeoutMs);
        timer.unref?.();
      });
    } finally {
      if (timer != null) clearTimeout(timer);
    }
  }

  /**
   * 脚本哨兵保存时校验（V189）：文件存在、可读、为普通文件、大小 ≤256KB、
   * realpath 后仍在属主项目工作区根内（防软链逃逸）。执行前 resolveScriptForExecution
   * 还会再验一次（防保存到执行之间的目录变更 / TOCTOU）。
   */
  private async validateScriptFile(userId: number, scriptPath: string | null): Promise<string> {
    const absolute = this.resolveScriptPathWithinProjectsRoot(userId, scriptPath);
    try {
      accessSync(absolute);
    } catch {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `脚本文件不存在：${scriptPath}（解析路径：${absolute}）`);
    }
    const stat = statSync(absolute);
    if (!stat.isFile()) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `脚本路径不是文件：${scriptPath}（解析路径：${absolute}）`);
    }
    if (stat.size > SCRIPT_PROBE_MAX_FILE_BYTES) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `脚本文件过大（上限 ${Math.floor(SCRIPT_PROBE_MAX_FILE_BYTES / 1024)}KB）`);
    }
    return absolute;
  }

  /**
   * 执行期脚本路径解析（V189）：保存后文件可能被删 / 挪动 / 被软链替换，执行前重新校验。
   * 校验失败以 BusinessException 上抛，由 runCheck 记一次失败走既有退避。
   */
  private async resolveScriptForExecution(userId: number, scriptPath: string | null): Promise<string> {
    const absolute = this.resolveScriptPathWithinProjectsRoot(userId, scriptPath);
    const stat = statSync(absolute);
    if (!stat.isFile()) {
      throw new Error(`脚本路径不是文件：${scriptPath}`);
    }
    if (stat.size > SCRIPT_PROBE_MAX_FILE_BYTES) {
      throw new Error(`脚本文件过大（上限 ${Math.floor(SCRIPT_PROBE_MAX_FILE_BYTES / 1024)}KB）`);
    }
    return absolute;
  }

  /**
   * 相对路径 → 属主项目工作区内的绝对路径（双侧共用）：
   * 格式（非绝对、无 `..` 段）→ resolve → realpath（解析软链）→ isUnder(projectsRoot) 双验。
   *
   * 返回的是**配置视角**路径而非 realpath 结果：存储根可能是挂载根软链
   * （如 `/opt/mao-data -> /data/mao-data`），realpath 会解析成宿主真实路径；
   * 而该路径随后要下发到属主容器执行，容器内只有与配置逐字节一致的挂载点
   * （决策 15「宿主机与容器路径一致」），宿主真实路径在容器内不存在——
   * 表现为探针报「脚本文件不存在」，且容器每次重建后必现。
   * 安全判定仍用 realFull/realRoot（防软链逃逸），仅返回口径做前缀还原。
   */
  private resolveScriptPathWithinProjectsRoot(userId: number, scriptPath: string | null): string {
    const rootResolver = this.deps.scriptProjectsRoot;
    if (rootResolver == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '脚本探针存储根未配置');
    }
    if (scriptPath == null || scriptPath.trim() === '') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '脚本哨兵必须填写脚本路径');
    }
    assertScriptPathFormat(scriptPath);
    const root = rootResolver(userId);
    const realRoot = realpathSafe(root);
    if (realRoot == null) {
      // 用户根 / projects 目录尚未创建：把根路径与「路径该怎么写」一起回给调用方，避免 Agent 反复试错。
      throw new BusinessException(
        ErrorCode.PARAM_INVALID,
        `项目工作区根目录不存在：${root}（脚本路径需相对该目录，形如 <项目名>/sentinels/check.sh）`,
      );
    }
    // 2026-12：允许本人 projects 根内的绝对路径（Agent 在通道会话里用 write_file 绝对路径写脚本后可直接填）。
    // 绝对路径先做纯词法前缀判断：根外直接拒绝且不探测目标是否存在（避免成为宿主文件存在性侧信道）；
    // 根内的再走 realpath，防软链逃逸。配置根与 realRoot 两个前缀都认：存储根是挂载软链时，
    // realpath / `pwd -P` 拿到的是 realRoot 视角的绝对路径。
    const full = isAbsolute(scriptPath) ? resolve(scriptPath) : resolve(root, scriptPath);
    if (isAbsolute(scriptPath) && !isUnder(full, resolve(root)) && !isUnder(full, realRoot)) {
      throw new BusinessException(
        ErrorCode.PARAM_INVALID,
        `脚本路径越出项目工作区：${scriptPath}（项目工作区根：${root}）`,
      );
    }
    const realFull = realpathSafe(full);
    if (realFull == null) {
      const projectDir = isAbsolute(scriptPath) ? null : projectDirOf(root, scriptPath);
      if (projectDir != null && realpathSafe(projectDir) == null) {
        throw new BusinessException(
          ErrorCode.PARAM_INVALID,
          `项目不存在：${projectDir}（请先创建项目再放置脚本；项目工作区根：${root}）`,
        );
      }
      throw new BusinessException(
        ErrorCode.PARAM_INVALID,
        `脚本文件不存在：${scriptPath}（解析路径：${full}；项目工作区根：${root}）`,
      );
    }
    if (!isUnder(realFull, realRoot)) {
      throw new BusinessException(
        ErrorCode.PARAM_INVALID,
        `脚本路径越出项目工作区：${scriptPath}（解析路径：${full}；项目工作区根：${root}）`,
      );
    }
    return toConfiguredViewPath(root, realRoot, realFull);
  }

  /**
   * 落库路径（DB 契约：相对 projects 根的 `<slug>/<子路径>`）：
   * - 相对路径入参原样保留（不解析软链——用户写的软链指示器不能被改写成真实目标，
   *   否则「换软链即换脚本」失效，且 update 改名会因路径变化误重置基线）；
   * - 绝对路径入参做词法归一化（`resolve` 后 relative，不 realpath），词法越界时退回
   *   realpath 视角的相对路径（绝对路径经软链指回根内的场景）。
   */
  private toStoredScriptPath(userId: number, inputPath: string | null, validatedAbsolute: string): string {
    if (inputPath == null || inputPath.trim() === '') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '脚本哨兵必须填写脚本路径');
    }
    const trimmed = inputPath.trim();
    if (!isAbsolute(trimmed)) return trimmed;
    const root = this.deps.scriptProjectsRoot?.(userId);
    if (root == null) return trimmed;
    const lexical = relative(resolve(root), resolve(trimmed));
    if (lexical !== '' && lexical !== '..' && !lexical.startsWith(`..${sep}`) && !isAbsolute(lexical)) {
      return lexical.split(sep).join('/');
    }
    const fallback = relative(root, validatedAbsolute);
    if (fallback === '' || fallback === '..' || fallback.startsWith(`..${sep}`) || isAbsolute(fallback)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `脚本路径无法归一化到项目工作区：${inputPath}`);
    }
    return fallback.split(sep).join('/');
  }

  /**
   * 脚本执行环境变量（V189 白名单 + 2026-11-20 凭据注入）。基础白名单绝不继承后端
   * 进程全量 env——后端 env 含 APP_SIGNAL_SECRET / 数据库密码等，整包下发即泄露
   * （技术方案 §6 R6）。HOME 指向属主运行时目录（shell-session-manager configureUserHome
   * 同款）；只读标识 MAO_WATCHER_ID / MAO_WATCHER_NAME。
   *
   * 凭据注入（推翻 2026-11-10 方案「占位符机制不扩展到脚本」的非目标决策）：与 agent
   * shell 工具（injectMaoToken / configureGitCredentials / 三级变量）同注入面，每次探针
   * 现取——探针进程一次性，spawn 时构建即等价 shell 的每命令前刷新。单项失败告警跳过
   * 不阻断探针（与 resolveProbeHeaders D2/D3 口径一致）。返回值拆 env（完整子进程环境，
   * host 模式直接 spawn）与 credentials（容器帧专用凭据载荷，见 ScriptProbeFrameCredentials）。
   */
  private async buildScriptProbeEnv(watcher: SignalWatcher): Promise<{ env: Record<string, string>; credentials: ScriptProbeFrameCredentials }> {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    };
    if (process.env.TZ != null && process.env.TZ !== '') env.TZ = process.env.TZ;
    const home = this.deps.scriptUserHome?.(watcher.userId);
    if (home != null && home !== '') env.HOME = home;
    if (watcher.id != null) env.MAO_WATCHER_ID = String(watcher.id);
    env.MAO_WATCHER_NAME = watcher.name;
    // 会话语义（2026-12）：哨兵存在触发目标会话时下发 MAO_SESSION_ID，脚本可经
    // `mao ... --session-id current` 把结果/状态操作回该会话；NEW_SESSION（尚未产生
    // 会话）与 REUSE_SESSION（指针未建立）为 null，不下发。
    const probeSessionId = watcher.triggerMode === 'SPECIFIED_SESSION'
      ? watcher.specifiedSessionId
      : watcher.triggerMode === 'REUSE_SESSION' ? watcher.reuseSessionId : null;
    if (probeSessionId != null && Number.isInteger(probeSessionId) && probeSessionId > 0) {
      env.MAO_SESSION_ID = String(probeSessionId);
    }

    const userId = watcher.userId;
    const [maoToken, ecpToken, gitTokens, larkUat, baseUrl, envVars] = await Promise.all([
      this.safeScriptCredential('MAO_TOKEN', userId, async () => (await this.deps.credentialResolver?.resolve(userId, 'MAO_TOKEN')) ?? null),
      this.safeScriptCredential('ECP_TOKEN', userId, async () => (await this.deps.credentialResolver?.resolve(userId, 'ECP_TOKEN')) ?? null),
      this.safeScriptCredential('GIT_TOKEN', userId, async () => (await this.deps.gitTokenProvider?.(userId, watcher.agentId)) ?? {}),
      this.safeScriptCredential('LARK_UAT', userId, async () => (await this.deps.larkUatProvider?.(userId)) ?? null),
      this.safeScriptCredential('MAO_BASE_URL', userId, async () => (await this.deps.baseUrlProvider?.()) ?? null),
      this.safeScriptCredential('ENV_VARS', userId, async () => (await this.deps.envVarsProvider?.(userId, this.scriptWorkspaceKey(watcher))) ?? {}),
    ]);

    const credentials: ScriptProbeFrameCredentials = {};
    if (maoToken) {
      env.MAO_TOKEN = maoToken;
      credentials.maoToken = maoToken;
    }
    if (ecpToken) {
      env.ECP_TOKEN = ecpToken;
      credentials.ecpToken = ecpToken;
    }
    if (baseUrl) {
      env.MAO_BASE_URL = baseUrl;
      credentials.maoBaseUrl = baseUrl;
    }
    if (larkUat) {
      env.LARKSUITE_CLI_USER_ACCESS_TOKEN = larkUat.uat;
      env.LARKSUITE_CLI_APP_ID = larkUat.appId;
      credentials.larkUat = larkUat;
    }
    const domainTokenMap = gitTokens ?? {};
    if (Object.keys(domainTokenMap).length > 0) {
      for (const [domain, token] of Object.entries(domainTokenMap)) {
        env[gitTokenEnvKey(domain)] = token;
      }
      const askpass = this.writeScriptAskpass(userId, home);
      if (askpass != null) {
        env.GIT_ASKPASS = askpass;
        Object.assign(env, gitAskpassEnv());
      }
      credentials.gitTokens = domainTokenMap;
    }
    // 三级环境变量最后并入：保留键（PATH/HOME/GIT_TOKEN_*/MAO_* 等）双保险过滤——
    // 装配层传的 resolveForSession 已过滤，此处兜底防装配替换实现，用户自配变量
    // 覆盖不了身份键与凭据键。
    for (const [key, value] of Object.entries(envVars ?? {})) {
      if (isReservedEnvKey(key)) continue;
      env[key] = value;
    }
    if (envVars != null && Object.keys(envVars).length > 0) credentials.envVars = envVars;
    return { env, credentials };
  }

  /** 哨兵三级变量的 workspace 绑定键：哨兵脚本项目根。 */
  private scriptWorkspaceKey(watcher: SignalWatcher): string | null {
    return this.deps.scriptProjectsRoot?.(watcher.userId) ?? null;
  }

  /** 单项凭据解析容错：失败告警跳过，不得冒泡到探针执行路径（与 resolveProbeHeaders 同口径）。 */
  private async safeScriptCredential<T>(name: string, userId: number, fn: () => Promise<T | null>): Promise<T | null> {
    try {
      return await fn();
    } catch (e) {
      harnessLog('warn', `[signal] script probe credential ${name} resolve failed, skip and probe continues, userId=${userId}: ${(e as Error).message}`);
      return null;
    }
  }

  /**
   * host 模式 askpass 落点：属主运行时 HOME 下固定路径，每次探针前重写（内容为静态
   * 模板，写入只为保证存在与权限；与 shell 会话的会话级落点互不干扰）。写入失败只降级
   * 为无 askpass（脚本内仍可用 GIT_TOKEN_* 自行取值），探针照常执行。
   */
  private writeScriptAskpass(userId: number, home: string | null | undefined): string | null {
    if (home == null || home === '') return null;
    try {
      mkdirSync(home, { recursive: true });
      const script = resolve(home, 'git-askpass.sh');
      writeFileSync(script, ASKPASS, { mode: 0o700 });
      return script;
    } catch (e) {
      harnessLog('warn', `[signal] write script probe askpass failed, git askpass disabled, userId=${userId}: ${(e as Error).message}`);
      return null;
    }
  }

  private normalizeInput(input: WatcherInput, legacyHeaderValues?: ReadonlySet<string>): {
    name: string;
    agentId: number;
    url: string;
    method: string;
    headers: Record<string, string> | null;
    /** 可选：undefined=未下发（复制时沿用源行解密值），null=显式清空。 */
    body?: string | null;
    intervalMinutes: number;
    compareMode: SignalCompareMode;
    jsonPath: string | null;
    promptTemplate: string;
    probeType: SignalProbeType;
    scriptPath: string | null;
    scriptTimeoutSeconds: number | null;
    triggerMode: SignalTriggerMode;
    specifiedSessionId: number | null;
    /** undefined=未下发（新建落 QUEUE，编辑沿用库值）；QUEUE/INTERRUPT=显式下发。 */
    busyMode?: SignalBusyMode;
    /** undefined=未下发（编辑沿用库值），null=关闭，1~100=开启。 */
    autoPauseThreshold?: number | null;
  } {
    const name = (input.name ?? '').trim();
    if (name.length === 0 || name.length > 128) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '哨兵名称需为 1~128 字符');
    }
    if (!Number.isInteger(input.agentId) || input.agentId <= 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'agentId 必须为正整数');
    }
    // 探针类型（V189）：缺省 HTTP（存量入参无此键时行为逐字不变）。
    const probeTypeRaw = (input.probeType ?? 'HTTP').trim().toUpperCase();
    if (!isSignalProbeType(probeTypeRaw)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '探针类型仅支持 HTTP/SCRIPT');
    }
    const probeType = probeTypeRaw;
    // 字段互斥（技术方案 §3.3）：SCRIPT 忽略 url/method/headers/body；HTTP 忽略 script 两键。
    // 单侧归空防双字段语义漂移（库里永远只留生效侧的值）。
    const url = probeType === 'HTTP' ? assertProbeUrl(input.url ?? '') : '';
    const method = probeType === 'HTTP' ? (input.method ?? 'GET').trim().toUpperCase() : 'GET';
    if (probeType === 'HTTP' && !SIGNAL_PROBE_METHODS.includes(method)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '方法仅支持 GET/POST');
    }
    const headers = probeType === 'HTTP'
      ? (input.headers == null ? null : assertProbeHeaders(input.headers, legacyHeaderValues))
      : null;
    // body 只对 POST 有意义：切到 GET 时强制清空，避免库里残留一段用户看不见、
    // 探针却仍会发送的请求体（BUG-E）。method 先归一化再判。
    const isPost = method === 'POST';
    const body = probeType === 'HTTP'
      ? (input.body == null || input.body === '' || !isPost ? null : input.body)
      : null;
    if (probeType === 'HTTP' && isPost && body == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'POST 方法必须填写请求体');
    }
    if (probeType === 'HTTP' && body != null && body.length > 64 * 1024) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '请求体过长（上限 64KB）');
    }
    const intervalMinutes = Number(input.intervalMinutes);
    const minInterval = probeType === 'SCRIPT' ? SCRIPT_PROBE_MIN_INTERVAL_MINUTES : WATCHER_MIN_INTERVAL_MINUTES;
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < minInterval || intervalMinutes > WATCHER_MAX_INTERVAL_MINUTES) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `轮询间隔需为 ${minInterval}~${WATCHER_MAX_INTERVAL_MINUTES} 的整数分钟`);
    }
    const compareMode = (input.compareMode ?? 'HASH').trim().toUpperCase();
    if (!isSignalCompareMode(compareMode)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '判定模式仅支持 HASH/JSON_FIELD/STATUS_CODE');
    }
    if (probeType === 'SCRIPT' && !isScriptCompareMode(compareMode)) {
      // exit code 是成败语义（非 0 = 探针失败计连败），不是变化判定输入
      throw new BusinessException(ErrorCode.PARAM_INVALID, '脚本哨兵判定模式仅支持 HASH/JSON_FIELD');
    }
    const jsonPath = compareMode === 'JSON_FIELD' ? (input.jsonPath ?? '').trim() : null;
    if (compareMode === 'JSON_FIELD' && (jsonPath == null || jsonPath === '')) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'JSON_FIELD 模式必须填写提取路径');
    }
    // 脚本路径（仅 SCRIPT）：格式校验在此（纯函数）；文件存在/大小/属主边界在
    // validateScriptFile（异步，create/update 落库前调用）。
    let scriptPath: string | null = null;
    if (probeType === 'SCRIPT') {
      const raw = (input.scriptPath ?? '').trim();
      if (raw === '') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '脚本哨兵必须填写脚本路径');
      }
      assertScriptPathFormat(raw);
      scriptPath = raw;
    }
    // 脚本超时（仅 SCRIPT）：null/缺省 = 默认 60s（落库 NULL，执行时取默认值）
    let scriptTimeoutSeconds: number | null = null;
    if (probeType === 'SCRIPT' && input.scriptTimeoutSeconds != null) {
      const timeout = Number(input.scriptTimeoutSeconds);
      if (!Number.isInteger(timeout) || timeout < SCRIPT_PROBE_MIN_TIMEOUT_SECONDS || timeout > SCRIPT_PROBE_MAX_TIMEOUT_SECONDS) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, `脚本超时需为 ${SCRIPT_PROBE_MIN_TIMEOUT_SECONDS}~${SCRIPT_PROBE_MAX_TIMEOUT_SECONDS} 的整数秒`);
      }
      scriptTimeoutSeconds = timeout;
    }
    const promptTemplate = (input.promptTemplate ?? '').trim();
    if (promptTemplate.length === 0 || promptTemplate.length > 2000) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '提示词模板需为 1~2000 字符');
    }
    // 触发方式仅归一化校验；复用会话的选择权在系统（指针自动维护），指定会话走 specifiedSessionId。
    const triggerMode = (input.triggerMode ?? 'NEW_SESSION').trim().toUpperCase();
    if (!isSignalTriggerMode(triggerMode)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '触发方式仅支持 NEW_SESSION/REUSE_SESSION/SPECIFIED_SESSION');
    }
    // 指定会话（V197）：非指定模式单侧归空（库里非指定模式恒无会话 id，防双字段语义漂移）；
    // 指定模式必须为正整数（存在/归属等异步校验在 create/update 的 assertSpecifiedSession）。
    let specifiedSessionId: number | null = null;
    if (triggerMode === 'SPECIFIED_SESSION') {
      const raw = input.specifiedSessionId;
      if (raw == null || !Number.isInteger(raw) || raw <= 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '指定会话模式必须选择执行会话');
      }
      specifiedSessionId = raw;
    }
    // 忙时行为（V244）：undefined=未下发（新建落 QUEUE / 编辑沿用库值），白名单 QUEUE/INTERRUPT。
    // 最终 triggerMode 为 NEW_SESSION 时显式 INTERRUPT 拒绝（每次新建空会话无忙时冲突）。
    let busyMode: SignalBusyMode | undefined;
    if (input.busyMode !== undefined) {
      const raw = input.busyMode.trim().toUpperCase();
      if (!isSignalBusyMode(raw)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '忙时行为仅支持 QUEUE/INTERRUPT');
      }
      if (triggerMode === 'NEW_SESSION' && raw === 'INTERRUPT') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '每次新建会话模式不支持忙时插队（busyMode 仅支持 QUEUE）');
      }
      busyMode = raw;
    }
    // 自动停用阈值（V243）：undefined=未下发（编辑沿用库值，normalize 不产出该键），
    // null=关闭，正整数限 1~100。0/负数/小数/越界一律拒绝，避免「0=每次失败都停」这类误解。
    let autoPauseThreshold: number | null | undefined;
    if (input.autoPauseThreshold !== undefined) {
      if (input.autoPauseThreshold == null) {
        autoPauseThreshold = null;
      } else {
        const raw = Number(input.autoPauseThreshold);
        if (!Number.isInteger(raw) || raw < SIGNAL_AUTO_PAUSE_THRESHOLD_MIN || raw > SIGNAL_AUTO_PAUSE_THRESHOLD_MAX) {
          throw new BusinessException(
            ErrorCode.PARAM_INVALID,
            `自动停用阈值需为 ${SIGNAL_AUTO_PAUSE_THRESHOLD_MIN}~${SIGNAL_AUTO_PAUSE_THRESHOLD_MAX} 的整数`,
          );
        }
        autoPauseThreshold = raw;
      }
    }
    return {
      name,
      agentId: input.agentId,
      url,
      method,
      headers: headers != null && Object.keys(headers).length > 0 ? headers : null,
      body,
      intervalMinutes,
      compareMode,
      jsonPath,
      promptTemplate,
      probeType,
      scriptPath,
      scriptTimeoutSeconds,
      triggerMode,
      specifiedSessionId,
      busyMode,
      autoPauseThreshold,
    };
  }

  private async requireOwned(userId: number, id: number): Promise<SignalWatcher> {
    const row = await this.deps.watcherRepo.findOwned(id, userId);
    if (row == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '哨兵不存在');
    }
    return row;
  }

  /** 管理后台读取：不校验归属，仅确认哨兵存在。 */
  private async requireExisting(id: number): Promise<SignalWatcher> {
    const row = await this.deps.watcherRepo.findById(id);
    if (row == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '哨兵不存在');
    }
    return row;
  }

  /**
   * 复制继承（技术方案 2026-10-27 §3.6.3）：从源哨兵行解密还原敏感值。
   * 视图是脱敏的（敏感请求头打码、body 只回长度），纯前端复制必丢凭据，
   * 因此敏感值一律走后端从源行解密继承，始终不落到前端、也不进任何新端点。
   *
   * - 掩码行（值等于 SECRET_MASK 的敏感键）→ 用源行解密 headers 还原；
   *   键在源行不存在（用户改了键名）→ 抛「请求头 X 需要填写新的值」，强制重填；
   * - body 未下发（undefined）且方法为 POST → 继承源行解密 body
   *   （源行无 body 时继承 null，由 normalizeInput 的 POST 必填校验拦住）；
   * - autoPauseThreshold / busyMode 未下发 → 继承源行值（与其它非敏感配置同口径；
   *   busyMode 在最终 triggerMode 为 NEW_SESSION 时不继承，避免非法组合）；
   * - 其余字段（含 triggerMode）随请求体原样下发，reuseSessionId 不继承（create 置空）。
   */
  private async applyCopyInheritance(userId: number, input: WatcherInput): Promise<{ input: WatcherInput; legacyHeaderValues: ReadonlySet<string> }> {
    const source = await this.requireOwned(userId, input.copyFrom!);
    const storedHeaders = this.decryptHeaders(source.headersJson);
    // 键未下发（undefined）= 整体继承源行解密 headers（与 body 的 undefined=继承语义对齐；
    // CLI `--copy-from` 不带 `--headers` 即此路径）；显式 null = 清空。
    const headers = input.headers !== undefined
      ? this.restoreMaskedHeaders(input.headers, storedHeaders)
      : storedHeaders;
    let body = input.body;
    if (body === undefined && (input.method ?? 'GET').trim().toUpperCase() === 'POST') {
      body = this.decryptBody(source.body);
    }
    const autoPauseThreshold = input.autoPauseThreshold !== undefined
      ? input.autoPauseThreshold
      : source.autoPauseThreshold ?? null;
    // 忙时行为（V244）：未下发时继承源行值（与 autoPauseThreshold 同口径）；但最终
    // triggerMode 为 NEW_SESSION 时不继承（否则「只传 copyFrom、不传 triggerMode」或小写
    // new_session 会继承出 INTERRUPT + NEW_SESSION 的非法组合）。
    const effectiveTriggerMode = (input.triggerMode ?? 'NEW_SESSION').trim().toUpperCase();
    const busyMode = input.busyMode !== undefined
      ? input.busyMode
      : (effectiveTriggerMode === 'NEW_SESSION' ? undefined : source.busyMode);
    // 源行存量值全部豁免 D4（review round 1）：源哨兵头里的旧 `{{...}}` 字面量
    // 随复制继承落到副本，副本落库的仍是同样的字面量，执行态与源哨兵一致（原样直发）。
    return { input: { ...input, headers, body, autoPauseThreshold, busyMode }, legacyHeaderValues: new Set(Object.values(storedHeaders)) };
  }

  /**
   * 复用指针有效性预检（技术方案 2026-10-27 §3.2.3）：会话被用户删/归档导致失效时
   * 清指针走新建，不计入 consecutive_failures。一次 SELECT 成本换「指针失效不烧连败、
   * 不触发停用」。归属/主会话/CLOUD/agentId 一致性 openRun 会复读校验，这里只做
   * 廉价的存在性预检（deleted 会话 findById 不返回，等同已删；ARCHIVED 会话在
   * 任务面板「已归档」专区，用户看不到活动，继续往里触发等于静默烧额度）。
   *
   * 注意 getSession 的生产实现（SessionService.getSession）在行不存在时**抛**
   * BusinessException(SESSION_NOT_FOUND) 而不是返回 null——依赖类型里的 null 分支
   * 在生产 wiring 下永不可达。这里必须自己兜住：否则异常会被 runCheck 的 try 吞成
   * 「触发失败」，用户删掉复用的会话后变化被静默吞掉、还白烧连败直到自动停用，
   * 且清指针的代码在异常点之后永不可达（指针一直是已删 id，每轮重复）。
   */
  private async isReusableSession(watcher: SignalWatcher, sessionId: number): Promise<boolean> {
    let session: WatcherSessionLookup | null;
    try {
      session = await this.deps.getSession(sessionId);
    } catch (e) {
      // 只把「会话不存在 / 已删」当指针失效；其它异常（如库瞬断）继续上抛，
      // 由 runCheck 记成本次触发失败——不能把瞬断误判成指针失效而丢掉原会话。
      if (e instanceof BusinessException && e.code === ErrorCode.SESSION_NOT_FOUND.code) return false;
      throw e;
    }
    if (session == null || session.userId !== watcher.userId) return false;
    if (session.sessionType === 'SUBAGENT' || session.sessionType === 'SIDE_TASK') return false;
    if (session.executionMode === 'LOCAL') return false;
    if (session.agentId !== watcher.agentId) return false;
    if (session.status === 'ARCHIVED') return false;
    return true;
  }

  /**
   * 指定会话校验（技术方案 2026-11-17 §4.3.2，保存与触发双侧共用）：存在（含归属，不匹配
   * 按不存在，不泄露会话存在性）→ 非边路 → 非 LOCAL → agentId 匹配 → 非 ARCHIVED，逐项给
   * 具体文案。与 webhook-trigger 的 assertBindableSession 同款语义，多一项 ARCHIVED 拒绝
   * （归档会话的活动在任务面板不可见，往里触发等于静默烧额度；openRun 不拒 ARCHIVED，此项必须自兜）。
   *
   * 其它异常（如库瞬断）上抛：触发侧由 runCheck 记成本次触发失败，不能把瞬断误判成配置失效。
   */
  private async assertSpecifiedSession(userId: number, sessionId: number | null, agentId: number): Promise<void> {
    if (sessionId == null || !Number.isInteger(sessionId) || sessionId <= 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '指定会话模式必须选择执行会话');
    }
    let session: WatcherSessionLookup | null;
    try {
      session = await this.deps.getSession(sessionId);
    } catch (e) {
      // 只把「会话不存在 / 已删」当配置失效；其它异常继续上抛（runCheck 记触发失败）。
      if (e instanceof BusinessException && e.code === ErrorCode.SESSION_NOT_FOUND.code) {
        throw new BusinessException(ErrorCode.SESSION_NOT_FOUND, '指定的会话不存在');
      }
      throw e;
    }
    if (session == null || session.userId !== userId) {
      throw new BusinessException(ErrorCode.SESSION_NOT_FOUND, '指定的会话不存在');
    }
    if (session.sharedWorkspaceId != null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '共享会话不支持绑定信号哨兵');
    }
    if (session.sessionType === 'SUBAGENT' || session.sessionType === 'SIDE_TASK') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '指定会话仅支持主会话');
    }
    if (session.executionMode === 'LOCAL') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '指定会话仅支持云端执行会话');
    }
    if (session.agentId !== agentId) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '指定会话需属于该哨兵的 Agent，请重新选择');
    }
    if (session.status === 'ARCHIVED') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '指定会话已归档，请先恢复或重新选择');
    }
  }

  private encryptHeaders(headers: Record<string, string> | null): string | null {
    if (headers == null) return null;
    return this.deps.cipher.encrypt(JSON.stringify(headers));
  }

  /**
   * 敏感请求头「留空不修改」语义的服务端承接：入参里值等于掩码的敏感键，
   * 用库内解密后的原值替换；非敏感键或非掩码值原样保留。
   * 键名按小写归一匹配——HTTP 头大小写不敏感，而 JS 对象键是精确匹配。
   *
   * 库内找不到对应键（用户把敏感键改名后留空）时抛错：否则 '******' 会字面量落库，
   * 之后每次探针都真的发出 `X-Api-Key: ******`，既连不上目标服务又白耗失败次数。
   */
  private restoreMaskedHeaders(input: Record<string, string> | null, stored: Record<string, string>): Record<string, string> | null {
    if (input == null) return null;
    const lowered = new Map(Object.entries(stored).map(([key, value]) => [key.toLowerCase(), value]));
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(input)) {
      if (value !== SECRET_MASK || !isSensitiveProbeHeader(key)) {
        result[key] = value;
        continue;
      }
      const restored = lowered.get(key.toLowerCase());
      if (restored == null) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, `请求头 ${key} 需要填写新的值`);
      }
      result[key] = restored;
    }
    return result;
  }

  /**
   * 展示 / 比对路径：解密失败吞成空请求头，避免密钥轮换后列表和编辑页打不开。
   * 执行路径必须用 {@link decryptHeadersStrict}，否则会丢掉 Authorization 照发探针。
   */
  private decryptHeaders(ciphertext: string | null): Record<string, string> {
    try {
      return this.decryptHeadersStrict(ciphertext);
    } catch {
      return {};
    }
  }

  private decryptHeadersStrict(ciphertext: string | null): Record<string, string> {
    if (ciphertext == null || ciphertext === '') return {};
    const parsed = JSON.parse(this.deps.cipher.decrypt(ciphertext)) as unknown;
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '哨兵凭据解密失败');
    }
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      result[key] = typeof value === 'string' ? value : String(value ?? '');
    }
    return result;
  }

  /** 入参吃 undefined：WatcherInput.body 可选（键未下发=复制时沿用源行）。 */
  private encryptBody(body: string | null | undefined): string | null {
    if (body == null) return null;
    return this.deps.cipher.encrypt(body);
  }

  /** 展示路径容错；执行路径用 {@link decryptBodyStrict}。 */
  private decryptBody(ciphertext: string | null): string | null {
    try {
      return this.decryptBodyStrict(ciphertext);
    } catch {
      return null;
    }
  }

  private decryptBodyStrict(ciphertext: string | null): string | null {
    if (ciphertext == null || ciphertext === '') return null;
    return this.deps.cipher.decrypt(ciphertext);
  }

  /** 供 existingRaw 比对用的公开包装（私有方法的窄暴露）。 */
  decryptHeadersForCompare(ciphertext: string | null): Record<string, string> {
    return this.decryptHeaders(ciphertext);
  }

  decryptBodyForCompare(ciphertext: string | null): string | null {
    return this.decryptBody(ciphertext);
  }

  private toView(row: SignalWatcher): SignalWatcherView {
    const headers = this.decryptHeaders(row.headersJson);
    const body = this.decryptBody(row.body);
    return {
      id: row.id!,
      name: row.name,
      agentId: row.agentId,
      url: row.url,
      method: row.method,
      headers: maskProbeHeaders(headers),
      hasBody: body != null,
      bodyLength: body == null ? 0 : body.length,
      intervalMinutes: row.intervalMinutes,
      compareMode: row.compareMode,
      jsonPath: row.jsonPath,
      promptTemplate: row.promptTemplate,
      probeType: row.probeType,
      scriptPath: row.scriptPath ?? null,
      scriptTimeoutSeconds: row.scriptTimeoutSeconds ?? null,
      status: row.status,
      lastValueHash: row.lastValueHash,
      lastCheckedAt: row.lastCheckedAt,
      lastChangedAt: row.lastChangedAt,
      consecutiveFailures: Number(row.consecutiveFailures ?? 0),
      triggerMode: row.triggerMode,
      busyMode: effectiveBusyMode(row),
      reuseSessionId: row.reuseSessionId ?? null,
      specifiedSessionId: row.specifiedSessionId ?? null,
      autoPauseThreshold: row.autoPauseThreshold ?? null,
      lastValueSnippet: row.lastValueSnippet ?? null,
      lastChangeOldSnippet: row.lastChangeOldSnippet ?? null,
      lastChangeNewSnippet: row.lastChangeNewSnippet ?? null,
      createdAt: row.createdAt ?? null,
    };
  }
}

/** 请求头键名统一小写并排序，用于「入参与库内值是否实质相同」的比对（HTTP 头大小写不敏感）。 */
function canonicalHeaders(headers: Record<string, string> | null): Record<string, string> | null {
  if (headers == null) return null;
  const result: Record<string, string> = {};
  // 排序：JSON.stringify 对键序敏感，多请求头时入参键序与库内不一致会产生假差异（BUG-L）
  for (const key of Object.keys(headers).sort()) {
    result[key.toLowerCase()] = headers[key]!;
  }
  return Object.keys(result).length > 0 ? result : null;
}

/** 库内原文 → 用于与入参比对的原始值（判定字段是否变化）。 */
function effectiveBusyMode(row: Pick<SignalWatcher, 'triggerMode' | 'busyMode'>): SignalBusyMode {
  // NEW_SESSION 恒为 QUEUE：防御存量/外部改库留下的非法组合（API 写入已保证不产生）。
  if (row.triggerMode === 'NEW_SESSION') return 'QUEUE';
  return row.busyMode ?? 'QUEUE';
}

function existingRaw(existing: SignalWatcher, field: keyof WatcherInput, service: WatcherService): unknown {
  switch (field) {
    case 'url': return existing.url;
    case 'method': return existing.method;
    // headers 口径与入参对齐：无请求头时为 null（不是空对象），键名小写归一，
    // 否则「未下发 headers」与「库内 {}」会被判成假差异而重置基线（BUG-H）。
    case 'headers': return canonicalHeaders(service.decryptHeadersForCompare(existing.headersJson));
    case 'body': return service.decryptBodyForCompare(existing.body);
    case 'compareMode': return existing.compareMode;
    case 'jsonPath': return existing.jsonPath;
    // V189 字段存量回落：迁移默认 'HTTP'/NULL，但内存构造的行（测试/旧快照）可能缺键，
    // undefined 与归一化值比较会被误判成「判定字段变化」而错误重置基线。
    case 'probeType': return existing.probeType ?? 'HTTP';
    case 'scriptPath': return existing.scriptPath ?? null;
    default: return undefined;
  }
}

/** 脚本路径格式校验（V189，纯函数）：项目工作区内相对路径 `<slug>/<子路径>`。 */
function assertScriptPathFormat(scriptPath: string): void {
  // 2026-12：接受绝对路径（限本人 projects 根内，归属校验在 resolveScriptPathWithinProjectsRoot）；
  // 相对路径仍要求 <项目slug>/<子路径> 形态。两种形态都不允许 .. 段。
  const segments = scriptPath.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '脚本路径不允许包含 .. 段');
  }
  if (segments.every((segment) => segment === '' || segment === '.')) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '脚本路径不能为空');
  }
}

/** realpath，路径不存在时返回 null（调用方给出业务错误文案）。 */
function realpathSafe(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

/**
 * 宿主真实路径 → 配置视角路径（前缀还原）：
 * `realFull` 已被 isUnder 校验限定在 `realRoot` 内，二者不同只可能是存储根是挂载软链
 * （如 `/opt/mao-data -> /data/mao-data`）。此时把 `realRoot` 前缀替换回配置值 `root`，
 * 得到的路径在宿主（软链可读）与属主容器（挂载点等于配置值）两侧都可达。
 * child 段原样保留——其内部软链在两侧是同一文件系统，替换后仍解析到同一目标。
 */
function toConfiguredViewPath(root: string, realRoot: string, realFull: string): string {
  if (realRoot === root) return realFull;
  if (realFull === realRoot) return root;
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (!realFull.startsWith(prefix)) return realFull;
  return `${root}${realFull.slice(realRoot.length)}`;
}

/** 相对脚本路径的首段（项目名）→ 项目目录绝对路径；无有效首段返回 null。 */
function projectDirOf(root: string, scriptPath: string): string | null {
  const first = scriptPath.split('/').find((segment) => segment !== '' && segment !== '.');
  return first == null ? null : resolve(root, first);
}

/** ScriptProbeResult → 既有判定管线的 ProbeResult（httpStatus 恒 null，exit code 由 check 行独立记录）。 */
function scriptProbeResultToProbeResult(script: ScriptProbeResult): ProbeResult {
  return script.ok
    ? { ok: true, httpStatus: null, body: script.stdout, bodyBytes: script.stdoutBytes, error: null, durationMs: script.durationMs }
    : { ok: false, httpStatus: null, body: null, bodyBytes: null, error: script.error, durationMs: script.durationMs };
}

/** 退避把 last_checked_at 写成未来时刻时，字典序比较即可（库内是 `YYYY-MM-DD HH:mm:ss`）。 */
function isFutureCheckedAt(value: string | null): boolean {
  if (value == null || value === '') return false;
  return value > formatDateTime(new Date());
}

function errorMessage(error: unknown): string {
  if (error instanceof BusinessException) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}
