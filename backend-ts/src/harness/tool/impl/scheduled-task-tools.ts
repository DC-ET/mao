import { BaseTool } from '../tool.js';
import { asBool, asIntStrict, asText, errorJson, parseObject, toJson } from '../json.js';
import type { SessionService } from '../../deps.js';
import { harnessLog } from '../../log.js';
import type { ScheduledTask, ScheduledTaskService } from '../../../schedule/scheduled-task.service.js';
import type { WatcherService } from '../../../signal/watcher.service.js';

/** WatcherService 经装配层晚绑定获取（harness 引擎装配先于 openapi 服务装配）。 */
export type SignalWatcherServiceRef = () => WatcherService;

/** list_scheduled_tasks 附带哨兵概要的体积上限（技术方案 2026-12-01 §4.6 D4）。 */
const SIGNAL_WATCHER_SUMMARY_LIMIT = 20;
const SIGNAL_WATCHER_NAME_LIMIT = 40;
const SIGNAL_WATCHER_TARGET_LIMIT = 120;
const SIGNAL_WATCHER_HINT = '以上为哨兵概要（按最近创建排序，名称/目标超长已截断）。完整信息请用 mao-cli：mao signal-watcher list / mao signal-watcher get --id <id>；新建或修改用 mao signal-watcher create/update。';

export class CreateScheduledTaskTool extends BaseTool {
  constructor(
    private readonly scheduledTaskService: ScheduledTaskService,
    private readonly sessionService: SessionService,
  ) { super(); }

  getName(): string { return 'create_scheduled_task'; }
  getDescription(): string {
    return '创建定时任务（仅响应用户直接表达的定时处理需求，禁止在自身任务执行中擅自给自己创建）。任务将按照指定的 cron 计划在创建会话中自动执行 Agent，且在当前对话结束后仍会长期按计划循环触发。适用于用户明确要求的场景：每日生成报告、定期巡检、一次性日期提醒等。执行过程中的轮询/检查（如盯发布状态、等构建完成）不要用本工具，应直接用 Shell 工具处理。一次性提醒（固定某月某日执行一次）执行后会自动完结。任务创建后绑定当前 Agent，并在创建时的会话中累积执行历史。若用户需求本质是高频、检测变化（分钟级盯接口/库存/价格/发布状态等），优先推荐使用信号哨兵（mao signal-watcher create，见 mao-cli 技能）：哨兵按间隔探测、只有变化才触发会话，成本低于高频定时任务；用户确认要定时执行再建定时任务。';
  }
  getInputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        name: { type: 'string', description: '任务名称，如\'新股申购检查\'' },
        prompt: { type: 'string', description: '触发时执行的任务本体：只描述要做的具体工作与输出要求，不要包含执行频率或调度措辞（频率由 cron_expression 控制）；也不要在其中要求创建/修改定时任务或做结束后的轮询检查。' },
        cron_expression: { type: 'string', description: 'cron 表达式，控制执行频率。推荐 Spring 6 位（秒 分 时 日 月 周）；标准 5 位（分 时 日 月 周，秒按 0）同样接受。固定月+日且周为通配时，不传 once 也会判成一次性。算不出下次触发时间（如 2 月 30 日）会拒绝创建。' },
        once: { type: 'boolean', description: '是否一次性任务（执行一次后自动完结）。固定某月某日的提醒类任务应传 true；不传时按 cron 形态自动判定。' },
        retry_max: { type: 'integer', description: '失败后最多再试几次（不含首次）。0 表示不重试，默认 2，最大 5。' },
        retry_interval_minutes: { type: 'integer', description: '失败重试的固定间隔（分钟）。默认 5，范围 1-60。' },
        missed_policy: { type: 'string', enum: ['RUN_ONCE', 'SKIP'], description: '服务停机错过触发点时：RUN_ONCE 补最近一次（默认），SKIP 只记录不补。' },
      },
      required: ['name', 'prompt', 'cron_expression'],
    };
  }
  getOutputSchema(): Record<string, unknown> { return { type: 'object' }; }
  getToolPrompt(): string {
    return `## create_scheduled_task 使用指南

### 适用边界（必须遵守）
- 定时任务功能**仅服务于用户直接表达的定时处理需求**（用户明确说"每天/每周/某日提醒或执行…"时才创建）
- **禁止在自身任务执行中擅自给自己设置定时任务**：任务一旦创建，会在本次对话/任务结束后仍长期循环执行，不会随当前任务结束而消失
- 执行过程中若需定时轮询/检查（如检查发布状态、盯部署/构建进度、等待外部系统就绪），**应直接使用 Shell 工具处理**（sleep 循环、await_async、wait_for 等），不要创建定时任务
- 任务本质是**高频、检测变化**（分钟级盯接口 / 库存 / 价格 / 发布状态等）时，优先推荐信号哨兵（「mao signal-watcher create」，见「mao-cli」技能）：哨兵按间隔探测、只有变化才触发会话，成本低于高频定时任务；用户确认要定时执行再建定时任务
- 用户未提出定时需求时，不要主动创建；也不要把"稍后继续查"包装成定时任务

当用户希望创建定时自动执行的任务时使用此工具。

### 执行方式
- 任务触发时在创建时的会话中执行，结果会出现在该会话中
- 如果触发时用户正在对话，任务消息会自动排队，等当前对话结束后执行

### cron 表达式规则
- 格式：秒 分 时 日 月 周（Spring 6位 cron）。标准 5 位（分 时 日 月 周）也接受，秒按 0；「0 8 15 8 *」与「0 0 8 15 8 ?」是同一触发点，都会自动判成一次性
- 算不出下次触发时间的表达式（如 2 月 30 日的 0 0 0 30 2 *）会拒绝创建
- "每天早上9点" → "0 0 9 * * ?"
- "每30分钟" → "0 */30 * * * ?"
- "工作日早上9点" → "0 0 9 * * MON-FRI"
- "每周一上午10点" → "0 0 10 * * MON"
- "每月1号早上9点" → "0 0 9 1 * ?"

### 一次性任务规则
- 只执行一次的提醒（如"8月15日早上8点提醒我"）用固定月+日的 cron："0 0 8 15 8 ?"，并传 once=true
- 一次性任务执行一次后自动完结（finished），不会再触发，也无需用户手动删除

### prompt 编写要求（重要）
- prompt 是触发时 Agent 要执行的**任务本体**，不是对任务的描述或设置请求
- 执行频率只写在 cron_expression 里，prompt 中不要出现"每天/每小时/每周"等调度措辞
- 严禁在 prompt 中要求创建、修改或删除定时任务——触发时的系统提示会要求 Agent 直接执行任务本身
- 不要引用本会话的临时文件路径（如 runtime 目录下的 skills），触发执行时这些路径可能已失效；技能请写技能名称
- 必须完整、自包含，因为执行时 Agent 只有任务历史，没有用户实时对话
- 应包含明确的输出要求
- 好的示例："查询昨日 GMV 总额。使用 bigdata-cli 技能（按其 SKILL.md 流程）查询官方 GMV 指标，报告统计日期、GMV 总额、币种、口径摘要；无法确认口径时说明阻塞原因，不编造金额。"
- 差的示例："每天执行一次，向当前飞书用户报告前一天的 GMV 总额"（"每天"属于 cron；"向当前飞书用户报告"在定时触发上下文中含义不明，结果会自动推送回创建会话的渠道）

### 失败重试与错过补偿
- 默认失败后再试 2 次、间隔 5 分钟；错过的触发点默认补最近一次，更早的只记为错过
- 日报、巡检这类"迟到总比没有好"保持默认即可
- 用户明确说"过了点就不要补"时传 missed_policy=SKIP
- 用户明确说不要重试时传 retry_max=0
- 预算不足、会话已删除不会重试；连续失败 3 个触发点会自动暂停并通知
`;
  }

  protected async executeWithUser(argumentsJson: string, sessionId: number | null, userId: number | null): Promise<string> {
    try {
      const args = this.parseArgsOrError(argumentsJson);
      const name = asText(args.name);
      const prompt = asText(args.prompt);
      const cronExpression = asText(args.cron_expression);
      const once = typeof args.once === 'boolean' ? args.once : undefined;
      const reliability = reliabilityFromArgs(args);
      const hasReliability = Object.keys(reliability).length > 0;
      let agentId: number | null = null;
      let resolvedUserId = userId;
      if (sessionId != null) {
        // getSession 契约：不存在即抛 SESSION_NOT_FOUND，返回即非空（OD-1）
        const current = await this.sessionService.getSession(sessionId);
        agentId = current.agentId ?? null;
        if (resolvedUserId == null) resolvedUserId = current.userId ?? null;
      }
      if (agentId == null) return errorJson('无法获取当前 Agent 信息，请确保在有效会话中创建定时任务');
      if (resolvedUserId == null) return errorJson('无法获取当前用户信息');
      const task = hasReliability
        ? await this.scheduledTaskService.createTask(resolvedUserId, agentId, sessionId!, name!, prompt!, cronExpression!, once, reliability)
        : await this.scheduledTaskService.createTask(resolvedUserId, agentId, sessionId!, name!, prompt!, cronExpression!, once);
      return toJson({
        success: true,
        task_id: task.id,
        name: task.name,
        cron_expression: task.cronExpression,
        next_fire_time: task.nextFireTime != null ? String(task.nextFireTime) : null,
        session_id: task.sessionId,
        message: `定时任务 '${name}' 已创建，下次执行时间: ${task.nextFireTime}`,
      });
    } catch (e) {
      harnessLog('error', 'CreateScheduledTaskTool failed', e);
      return errorJson((e as Error).message ?? '未知错误');
    }
  }
}

export class ListScheduledTasksTool extends BaseTool {
  constructor(
    private readonly scheduledTaskService: ScheduledTaskService,
    private readonly getSignalWatcherService?: SignalWatcherServiceRef,
  ) { super(); }
  getName(): string { return 'list_scheduled_tasks'; }
  getDescription(): string { return '列出当前用户的定时任务，默认不含已完结（finished=1）任务，需要查看历史完结任务时传 include_finished=true；同时返回本人信号哨兵概要（最多 20 条、字段截断），便于判断高频检测类需求是否已由哨兵承接。列表不含任务 prompt（控制上下文体积），查看某个任务的完整内容用 get_scheduled_task。'; }
  getInputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        include_finished: { type: 'boolean', description: '是否包含已完结任务（一次性任务执行完、或不再触发的历史任务），默认 false。仅在需要复查历史/清理旧任务时传 true。' },
      },
    };
  }
  getOutputSchema(): Record<string, unknown> { return { type: 'object' }; }

  protected async executeWithUser(argumentsJson: string, _sessionId: number | null, userId: number | null, _workspace: string | null): Promise<string> {
    try {
      if (userId == null) return errorJson('无法获取当前用户信息');
      const args = this.parseArgsOrError(argumentsJson);
      const includeFinished = asBool(args.include_finished, false);
      const all = await this.scheduledTaskService.listByUser(userId);
      // 已完结任务不再触发，长期累积会挤占上下文；默认滤掉，模型需要时显式 include_finished=true。
      const tasks = (includeFinished ? all : all.filter((task) => Number(task.finished) !== 1)).map(stripListNoise);
      const payload: Record<string, unknown> = { tasks, total: tasks.length };
      if (!includeFinished) {
        const hidden = all.length - tasks.length;
        payload.finished_hidden = hidden;
        if (hidden > 0) payload.finished_hidden_hint = '已省略已完结任务；如需查看请传 include_finished=true。';
      }
      const watchers = await this.listSignalWatcherSummary(userId);
      if (watchers == null) {
        // 服务未装配（如裁剪装配 / 单测）：不输出该字段，也不让任务列表失败
      } else if (watchers.error != null) {
        payload.signal_watchers_error = watchers.error;
      } else {
        payload.signal_watchers = watchers.items;
        payload.signal_watchers_total = watchers.total;
        payload.signal_watchers_truncated = watchers.truncated;
        if (watchers.total > 0) payload.signal_watchers_hint = SIGNAL_WATCHER_HINT;
      }
      return toJson(payload);
    } catch (e) {
      return errorJson((e as Error).message);
    }
  }

  /**
   * 哨兵概要（D4：控制工具结果体积）：
   * - 最多 SIGNAL_WATCHER_SUMMARY_LIMIT 条（WatcherService.list 按 id DESC = 最近创建的在前）；
   * - name / target 截断，附 hint 指向 mao-cli 查完整信息；
   * - 读取失败降级为 signal_watchers_error，不影响定时任务列表。
   */
  private async listSignalWatcherSummary(userId: number): Promise<{
    items: Array<Record<string, unknown>>; total: number; truncated: boolean; error: string | null;
  } | null> {
    const getter = this.getSignalWatcherService;
    if (getter == null) return null;
    try {
      const watchers = await getter().list(userId);
      const items = watchers.slice(0, SIGNAL_WATCHER_SUMMARY_LIMIT).map((w) => ({
        watcher_id: w.id,
        name: truncateByCodePoint(w.name, SIGNAL_WATCHER_NAME_LIMIT),
        agent_id: w.agentId,
        probe_type: w.probeType,
        target: truncateByCodePoint(
          w.probeType === 'SCRIPT' ? (w.scriptPath ?? '') : `${w.method} ${w.url}`,
          SIGNAL_WATCHER_TARGET_LIMIT,
        ),
        interval_minutes: w.intervalMinutes,
        status: w.status,
        trigger_mode: w.triggerMode,
        last_changed_at: w.lastChangedAt,
      }));
      return {
        items,
        total: watchers.length,
        truncated: watchers.length > SIGNAL_WATCHER_SUMMARY_LIMIT,
        error: null,
      };
    } catch (e) {
      return { items: [], total: 0, truncated: false, error: (e as Error).message ?? '信号哨兵列表读取失败' };
    }
  }
}

/**
 * 列表条目瘦身（D4 同思路）：prompt 是体积大头（TEXT 无上限）且对「有哪些任务」没有
 * 决策价值；userId 与 deleted 是每条相同的冗余。需要 prompt 时按 id 走 get_scheduled_task。
 */
const LIST_NOISE_KEYS = new Set(['prompt', 'userId', 'deleted']);

function stripListNoise(task: ScheduledTask): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(task)) {
    if (LIST_NOISE_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

export class GetScheduledTaskTool extends BaseTool {
  constructor(private readonly scheduledTaskService: ScheduledTaskService) { super(); }
  getName(): string { return 'get_scheduled_task'; }
  getDescription(): string { return '查看当前用户某一个定时任务的完整详情（含触发时执行的 prompt）。list_scheduled_tasks 只返回概要、不含 prompt，需要确认任务具体做什么、或修改前核对内容时按 id 用本工具查询。'; }
  getInputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        task_id: { type: 'integer', description: '定时任务 ID，来自 list_scheduled_tasks 返回的 tasks[].id。' },
      },
      required: ['task_id'],
    };
  }
  getOutputSchema(): Record<string, unknown> { return { type: 'object' }; }

  protected async executeWithUser(argumentsJson: string, _sessionId: number | null, userId: number | null, _workspace: string | null): Promise<string> {
    try {
      const args = this.parseArgsOrError(argumentsJson);
      // 与 update/delete 同口径：严格整数，Number(null)/Number('') 的 0 不得当真实任务 id 查询
      const taskId = asIntStrict(args.task_id, 0);
      if (!(taskId > 0)) return errorJson('缺少必填参数: task_id');
      if (userId == null) return errorJson('无法获取当前用户信息');
      const task = await this.scheduledTaskService.getTaskForUser(taskId, userId);
      return toJson({ task });
    } catch (e) {
      return errorJson((e as Error).message);
    }
  }
}

export class UpdateScheduledTaskTool extends BaseTool {
  constructor(private readonly scheduledTaskService: ScheduledTaskService) { super(); }
  getName(): string { return 'update_scheduled_task'; }
  getDescription(): string { return '更新已有定时任务的名称、prompt、cron、once 或状态。仅维护用户已创建的任务；不要用本工具把执行中的轮询需求改造成新调度。只改名称或提示词不会重新激活已完结任务；要重新排期须显式传入 cron、once 或把状态设回 ACTIVE。'; }
  getInputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        task_id: { type: 'integer' },
        name: { type: 'string' },
        prompt: { type: 'string' },
        cron_expression: { type: 'string' },
        status: { type: 'string' },
        once: { type: 'boolean', description: '是否一次性任务（执行一次后自动完结）。' },
        retry_max: { type: 'integer', description: '失败后最多再试几次（不含首次）。0 表示不重试，默认 2，最大 5。' },
        retry_interval_minutes: { type: 'integer', description: '失败重试的固定间隔（分钟）。默认 5，范围 1-60。' },
        missed_policy: { type: 'string', enum: ['RUN_ONCE', 'SKIP'], description: 'RUN_ONCE 补最近一次错过的触发（默认）；SKIP 只记录不补。' },
      },
      required: ['task_id'],
    };
  }
  getOutputSchema(): Record<string, unknown> { return { type: 'object' }; }

  protected async executeWithUser(argumentsJson: string, _sessionId: number | null, userId: number | null): Promise<string> {
    try {
      const args = this.parseArgsOrError(argumentsJson);
      // Number(null)/Number('')/Number([]) 都是 0，能通过 isFinite 校验把「任务 #0」当真实任务查询，
      // 回传误导性的「任务不存在」；asIntStrict 只接受本身就是整数的 number 或纯整数字符串
      const taskId = asIntStrict(args.task_id, 0);
      if (!(taskId > 0)) return errorJson('缺少必填参数: task_id');
      if (userId == null) return errorJson('无法获取当前用户信息');
      const reliability = reliabilityFromArgs(args);
      const once = typeof args.once === 'boolean' ? args.once : null;
      const task = Object.keys(reliability).length > 0
        ? await this.scheduledTaskService.updateTask(
          taskId, userId, asText(args.name), asText(args.prompt), asText(args.cron_expression), asText(args.status),
          once, reliability)
        : await this.scheduledTaskService.updateTask(
          taskId, userId, asText(args.name), asText(args.prompt), asText(args.cron_expression), asText(args.status),
          once);
      return toJson({ success: true, task });
    } catch (e) {
      return errorJson((e as Error).message);
    }
  }
}

export class DeleteScheduledTaskTool extends BaseTool {
  constructor(private readonly scheduledTaskService: ScheduledTaskService) { super(); }
  getName(): string { return 'delete_scheduled_task'; }
  getDescription(): string { return '删除当前用户的定时任务。'; }
  getInputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: { task_id: { type: 'integer' } },
      required: ['task_id'],
    };
  }
  getOutputSchema(): Record<string, unknown> { return { type: 'object' }; }

  protected async executeWithUser(argumentsJson: string, _sessionId: number | null, userId: number | null): Promise<string> {
    try {
      const args = this.parseArgsOrError(argumentsJson);
      // 与 update 同口径：严格整数，Number(null)/Number('') 的 0 不得当真实任务 id 查询
      const taskId = asIntStrict(args.task_id, 0);
      if (!(taskId > 0)) return errorJson('缺少必填参数: task_id');
      if (userId == null) return errorJson('无法获取当前用户信息');
      await this.scheduledTaskService.deleteTask(taskId, userId);
      return toJson({ success: true, task_id: taskId });
    } catch (e) {
      return errorJson((e as Error).message);
    }
  }
}

/** 按 Unicode 码点截断（避免把 emoji / 代理对切成乱码），超出追加省略号。 */
function truncateByCodePoint(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

function reliabilityFromArgs(args: Record<string, unknown>): { retryMax?: number; retryIntervalMinutes?: number; missedPolicy?: string } {
  const out: { retryMax?: number; retryIntervalMinutes?: number; missedPolicy?: string } = {};
  if (args.retry_max != null && args.retry_max !== '') {
    const value = Number(args.retry_max);
    if (!Number.isInteger(value)) throw new Error('retry_max 必须为整数');
    out.retryMax = value;
  }
  if (args.retry_interval_minutes != null && args.retry_interval_minutes !== '') {
    const value = Number(args.retry_interval_minutes);
    if (!Number.isInteger(value)) throw new Error('retry_interval_minutes 必须为整数');
    out.retryIntervalMinutes = value;
  }
  if (args.missed_policy != null && String(args.missed_policy).trim() !== '') {
    out.missedPolicy = String(args.missed_policy).trim();
  }
  return out;
}
