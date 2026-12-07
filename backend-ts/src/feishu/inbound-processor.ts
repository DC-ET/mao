import type { FeishuInboundHandler, FeishuNormalizedMessage, FeishuInboundContext, FeishuReply, FeishuPostFileItem } from './types.js';
import { inboundFileItems, inboundImageKeys, isInboundAttachmentOnly, feishuCreateTimeMs } from './event-normalizer.js';
import { groupCommandTextOf, isGroupNewSessionCommand, isNewSessionCommand, stripFeishuMentionNames } from './agent-inbound-handler.js';
import { parseChannelCommand } from '../common/channel-command.js';
import type { FeishuMessageService } from './message.service.js';
import { botSenderLabel, isBotSender } from './message.service.js';
import { describeMessageText, FEISHU_CARD_UPGRADE_FALLBACK } from './message-detail.js';
import type { FeishuMessageDetail } from './message-detail.js';
import { isUnexpandedMergeForwardText } from './merge-forward.js';
import { InboundMergeWindow } from '../common/inbound-merge-window.js';

/** 触发前同步补齐的待富化行上限：正常只有刚到达的一两条，上限只是防御僵死行拖慢触发。 */
const PENDING_FLUSH_LIMIT = 10;

/** 话题根补拉的等待上限：补拉只是上下文增强，飞书接口挂死不能拖住整轮触发（超时后迟到事件仍会兜底）。 */
const ROOT_BACKFILL_TIMEOUT_MS = 8000;

/** 可并入合并窗口的消息类型；其余（image/file/sticker/audio/video 等）到达即冲刷窗口后单独处理。
 *  带内嵌图片的 post 也豁免（imageKeys 非空）：媒体不跨消息合并，Agent 仍可按 msg 占位懒加载。 */
const JOINABLE_MESSAGE_TYPES = new Set(['text', 'merge_forward', 'post', 'interactive']);

export interface FeishuInboundProcessorOptions {
  messageService?: FeishuMessageService;
  isBotMentioned?: (event: FeishuNormalizedMessage) => boolean;
  senderLabel?: (event: FeishuNormalizedMessage) => string;
  sendReply?: (accountId: string, event: FeishuNormalizedMessage, text: string) => Promise<void>;
  authorizeSender?: (accountId: string, event: FeishuNormalizedMessage) => Promise<boolean>;
  resolveUserId?: (accountId: string, event: FeishuNormalizedMessage) => Promise<number | null>;
  onUnauthorized?: (accountId: string, event: FeishuNormalizedMessage) => Promise<void>;
  sendUnauthorizedCard?: (accountId: string, event: FeishuNormalizedMessage) => Promise<boolean>;
  /** 未绑定/未授权时的引导文案；可包含绑定链接。 */
  unauthorizedText?: (accountId: string, event: FeishuNormalizedMessage) => Promise<string> | string;
  resolveSenderName?: (accountId: string, event: FeishuNormalizedMessage) => Promise<string | null>;
  /** 解析被引用/回复消息的内容文本（含 [引用消息] 前缀）；返回 null 表示无法解析。 */
  resolveQuotedMessage?: (accountId: string, event: FeishuNormalizedMessage) => Promise<string | null>;
  /** 群聊图片入站即下载（非懒加载）：按 imageKey 下载并返回落盘绝对路径嵌入占位文本；null/抛错表示失败，保留懒加载占位符。 */
  downloadGroupImage?: (accountId: string, event: FeishuNormalizedMessage, imageKey: string, index: number) => Promise<string | null>;
  /** 群聊文件入站即下载：返回落盘绝对路径嵌入占位文本；null/抛错保留懒加载占位符。
   *  item 指定多文件消息（post.files）中的单个文件；缺省取事件顶层 file_key（单文件消息）。 */
  downloadGroupFile?: (accountId: string, event: FeishuNormalizedMessage, item?: FeishuPostFileItem, index?: number) => Promise<string | null>;
  /** 话题会话映射查询：threadId 存在且映射命中（机器人已在该话题中）时免 @ 触发。 */
  resolveThreadSession?: (accountId: string, event: FeishuNormalizedMessage) => Promise<{ sessionId: number } | null>;
  /**
   * 触发前确保话题会话映射已存在。话题水位线存在 `feishu_thread_session.last_context_log_id`，
   * 而该行原先要等 handler.onMessage 才创建：首个触发在 buildGroupContext 里推进水位线时行还不存在，
   * UPDATE 命中 0 行且不报错，水位线永久停在 0，同一话题的下一次触发会把已注入过的窗口重复注入。
   * 必须在 buildGroupContext 之前调用（授权已通过，不会为用户未授权的话题建会话）。
   */
  ensureThreadSession?: (accountId: string, context: FeishuInboundContext) => Promise<{ sessionId: number } | null>;
  /** interactive 卡片入站占位升级：事件 content 被飞书降级时按 messageId 拉详情补真实文本；null/抛错保留占位。 */
  resolveMessageText?: (accountId: string, messageId: string) => Promise<string | null>;
  /**
   * 展开合并转发。返回 null 或空串表示失败，调用方保留固定英文。
   * workspace 为会话工作区；定位失败时传 null，只做字数截断。
   */
  expandMergeForward?: (accountId: string, messageId: string, workspace: string | null) => Promise<string | null>;
  /** 合并转发落盘用的会话工作区。群聊按 chatId，私聊按 private-{userId}；失败返回 null。 */
  resolveMergeWorkspace?: (accountId: string, event: FeishuNormalizedMessage) => Promise<string | null> | string | null;
  /** 按 messageId 拉取消息详情（话题根消息补拉用）。缺失时跳过补拉，行为与本改动前一致。 */
  fetchMessageDetail?: (accountId: string, messageId: string) => Promise<FeishuMessageDetail | null>;
  /** 入站防抖合并窗口时长（ms）。0 = 关闭：消息到达即单条触发，行为与加窗之前一致。 */
  mergeWindowMs?: number;
}

/**
 * 窗口条目：到达即完成重活（claim、群日志、富化登记、合并转发展开），
 * 只把 handler.onMessage 这一个触发点挂到窗口上；flush 时批内合并为一次触发。
 * kind='file' 为群聊纯文件（ingest-only，不触发任务），一律豁免出窗。
 */
interface FeishuWindowEntry {
  kind: 'trigger' | 'file';
  accountId: string;
  /** 已解析发送人名、（p2p）合并转发摘录替换后的事件。 */
  event: FeishuNormalizedMessage;
  senderLabel: string;
  maoUserId?: number;
  messageId: string;
  /** process() 入口同步分配的到达序号：保证合并顺序 = 到达顺序（prepare 耗时不同不会乱序）。 */
  arrivalSeq: number;
  /** 群日志行 ID（prepare 时落库）；p2p 无日志行为 undefined。
   *  触发前补齐待富化行时只等到此 ID 及更早的行：更晚的行属于后续触发，
   *  等它会把本批挂在后到消息的后台富化上，让后到消息的触发反超本批（合并顺序被破坏）。 */
  logId?: number;
  /** 本批话题根补拉的待富化行快照（展开失败时为非空）：本批单独补富化，不受 pending 快照 LIMIT 影响。 */
  rootPending?: { id: number; messageId: string; msgType: string };
}

export class FeishuInboundProcessor {
  /** 同群保序门闩：群消息「写入日志」与触发时「读取上下文」必须按到达顺序执行，
   * 防止并发入站处理乱序（图片尚未入库、水位线已被触发推进，导致该消息永远进不了上下文）。 */
  private readonly chatOrderQueues = new Map<string, Promise<unknown>>();

  /** 后台富化在飞行登记（logId → 富化 Promise）：触发路径据此等待而非重复展开。 */
  private readonly enrichments = new Map<number, Promise<void>>();

  /** process() 入口同步分配的到达序号（跨 bot 单调即可，窗口内只比较同键条目）。 */
  private arrivalSeqCounter = 0;

  /** 话题最近一次触发批次的「最新消息创建时间」（ms）：识别飞书事件乱序迟到。
   *  key = accountId:chatId:threadId。只存内存：重启后迟到事件会正常触发一次（宁可重复不丢内容）。 */
  private readonly lastTriggeredCreateTime = new Map<string, number>();

  /** 话题根补拉的在飞行任务（accountId:chatId:rootId）：并发触发只拉一次，避免重复 API 调用与图片并发写盘。 */
  private readonly rootBackfills = new Map<string, Promise<{ logId: number; pending: { id: number; messageId: string; msgType: string } | null } | null>>();

  /** 已注入过上下文的群日志行内容（logId → content）：迟到判定用它确认「当前内容确实被 Agent 看过」，
   *  补拉占位被展开/回填后内容会变，此时不能跳过（否则新内容只留在库里，永远进不了会话）。 */
  private readonly injectedContentById = new Map<number, string>();

  /** 入站防抖合并窗口：windowMs=0 时所有消息走豁免路径单条触发，与现状恒等。 */
  private readonly window: InboundMergeWindow<FeishuWindowEntry>;

  constructor(private readonly handler: FeishuInboundHandler, private readonly options: FeishuInboundProcessorOptions = {}) {
    this.window = new InboundMergeWindow<FeishuWindowEntry>({
      windowMs: options.mergeWindowMs ?? 0,
      keyOf: (entry) => this.windowKeyOf(entry),
      dedupeKeyOf: (entry) => entry.messageId,
      canJoin: (entry) => this.canJoinEntry(entry),
      seqOf: (entry) => entry.arrivalSeq,
      onFlush: (batch) => this.flushEntries(batch),
    });
  }

  /** 关机时 best-effort 冲刷在途窗口（只保证触发启动，执行由停机收尾等待/标记）。 */
  async flushAll(): Promise<void> {
    await this.window.flushAll();
  }

  private runInChatOrder<T>(accountId: string, chatId: string | null, fn: () => Promise<T>): Promise<T> {
    return this.reserveChatOrder(accountId, chatId).run(fn) as Promise<T>;
  }

  /**
   * 同步占位 chat-order 队列位置，返回一次性运行器 + 兜底释放。
   * 豁免消息（群 `/new`、图片等）的 flush 会冲刷并并发启动前一批 triggerMerged，而两条路径
   * 到达 chat-order 队列的时刻受各自中途 await 影响（引用解析是真实网络往返、待富化补齐）——
   * 若 /new 的指针切换插队到先到消息的上下文读取之前，旧任务正文会被读进新会话（R1）。
   * 必须在 triggerMerged 入口（任何 await 之前）占位，保证「flush 到达序 = 上下文读取/切换序」，
   * 与各路径自身的 await 数量无关。
   * run() 完成后自动释放；占位后路径异常未 run 时由调用方 finally 调 release() 空跑释放，
   * 否则该 chat 的队列永久卡死、整群消息停摆。
   */
  private reserveChatOrder(accountId: string, chatId: string | null): {
    run: <T>(fn: () => Promise<T>) => Promise<T>;
    release: () => void;
  } {
    const key = `${accountId}:${chatId ?? ''}`;
    const previous = this.chatOrderQueues.get(key) ?? Promise.resolve();
    let released = false;
    let ran = false;
    let releaseNow!: () => void;
    const current = new Promise<void>((resolve) => { releaseNow = () => { released = true; resolve(); }; });
    const queued = previous.then(() => current);
    this.chatOrderQueues.set(key, queued);
    return {
      run: <T,>(fn: () => Promise<T>): Promise<T> => {
        ran = true;
        return previous.then(fn).finally(() => {
          if (!released) releaseNow();
        }) as Promise<T>;
      },
      release: () => {
        if (!ran) releaseNow();
      },
    };
  }

  /** 登记后台富化在飞行任务；完成（无论成败）后摘登记，供 flushPendingEnrichments 判断能否直接等待。 */
  private trackEnrichment(logId: number, enrichment: Promise<void>): void {
    this.enrichments.set(logId, enrichment);
    void enrichment.finally(() => {
      if (this.enrichments.get(logId) === enrichment) this.enrichments.delete(logId);
    }).catch(() => undefined);
  }

  /**
   * 入站主入口：prepare（到达即完成 claim/日志/富化登记/合并转发展开）→ 窗口 submit。
   * `bypassWindow` 供绑定后补投使用：不经过窗口，立即单条触发（与加窗前的补投行为一致）。
   */
  async process(accountId: string, event: FeishuNormalizedMessage, skipClaim = false, options: { bypassWindow?: boolean } = {}): Promise<void> {
    if (event.senderId == null || event.messageId == null) return;
    // 到达序号必须在任何 await 之前同步分配：prepare 耗时差异（合并转发展开是网络调用）
    // 会让 submit 顺序偏离到达顺序，批内排序以此恢复「合并顺序 = 到达顺序」。
    const arrivalSeq = (this.arrivalSeqCounter += 1);
    const entry = await this.prepareOne(accountId, event, skipClaim, arrivalSeq);
    if (entry == null) return;
    if (options.bypassWindow) {
      await this.flushEntries([entry]);
      return;
    }
    // 迟到事件（创建时间早于同话题上一次触发，且已被注入过上下文）只收尾 claim，不再触发新任务：
    // 飞书事件不保证按创建顺序投递，实测合并转发卡片会比同秒发出的 @ 文本晚 20s+ 到达。
    if (await this.isLateInjectedMessage(entry)) {
      await this.finishSkippedLateEntry(entry);
      return;
    }
    await this.window.submit(entry);
  }

  /** 迟到事件的 claim 收尾：与 flushEntries 的单条 finally 语义一致（不入窗，不会再有 flush 收尾）。 */
  private async finishSkippedLateEntry(entry: FeishuWindowEntry): Promise<void> {
    const messageService = this.options.messageService;
    if (messageService == null) return;
    try {
      await messageService.completeInboundMessage(entry.accountId, entry.messageId);
    } catch (error) {
      console.warn(`飞书迟到消息 claim 收尾失败, messageId=${entry.messageId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 话题触发键（迟到判定按话题隔离；不含发送者：A 转发、B 追问的跨用户乱序也要能识别）。 */
  private threadTriggerKey(entry: FeishuWindowEntry): string {
    const event = entry.event;
    return `${entry.accountId}:${event.chatId ?? ''}:${event.threadId ?? ''}`;
  }

  /**
   * 迟到事件判定：话题内消息创建时间早于该话题上一次触发，且该日志行是「非触发消息」
   * （is_mention=0，典型是补拉入库的话题根）并已不高于话题水位线时，跳过触发。
   * - 必须 is_mention=0：触发消息自身的行是 is_mention=1，buildGroupContext 只推进水位线、
   *   不注入正文；仅凭「logId ≤ 水位线」会把它误判成已注入，静默吞掉用户消息；
   * - 必须已注入过：先发但事件后到、从未进过上下文的消息仍要触发一次，宁可重复也不吞内容；
   * - 只对窗口路径生效：绑定后补投（bypassWindow）保留原语义，必须触发。
   */
  private async isLateInjectedMessage(entry: FeishuWindowEntry): Promise<boolean> {
    const event = entry.event;
    if (entry.kind !== 'trigger' || event.chatType !== 'group') return false;
    if (event.threadId == null || event.threadId === '') return false;
    const createdMs = feishuCreateTimeMs(event.createTime);
    if (createdMs == null) return false;
    const key = this.threadTriggerKey(entry);
    const last = this.lastTriggeredCreateTime.get(key);
    if (last == null || createdMs >= last) return false;
    const messageService = this.options.messageService;
    if (messageService == null || event.chatId == null) return false;
    if (typeof messageService.findGroupMessageLogState !== 'function'
      || typeof messageService.findThreadContextWatermark !== 'function') return false;
    let state: { id: number; isMention: boolean; msgType: string; content: string } | null = null;
    let watermark = 0;
    try {
      state = await messageService.findGroupMessageLogState(entry.accountId, event.chatId, entry.messageId);
      if (state == null || state.isMention) return false;
      // 合并转发仍是「未展开」占位：Agent 没拿到正文，不能跳过（宁可多触发一轮）。
      if (state.msgType === 'merge_forward' && isUnexpandedMergeForwardText(state.content)) return false;
      // 只有「当前内容与注入时完全一致」才说明 Agent 确实看过：补拉占位被迟到事件展开后内容会变，
      // 水位线只记 logId，不能证明新内容进过上下文。
      const injected = this.injectedContentById.get(state.id);
      if (injected == null || injected !== state.content) return false;
      watermark = await messageService.findThreadContextWatermark(entry.accountId, event.threadId);
    } catch {
      return false;
    }
    if (state.id > watermark) return false;
    console.warn(`飞书话题消息乱序迟到，已注入过上下文，跳过重复触发, messageId=${entry.messageId}, threadId=${event.threadId}, createTime=${event.createTime}, lastTriggerCreateTime=${last}, logId=${state.id}, watermark=${watermark}`);
    return true;
  }

  /** 记录本批触发的消息创建时间（按话题取最大值），供后续迟到事件判定。 */
  private markTriggeredCreateTimes(entries: FeishuWindowEntry[]): void {
    for (const entry of entries) {
      const event = entry.event;
      if (event.chatType !== 'group' || event.threadId == null || event.threadId === '') continue;
      const createdMs = feishuCreateTimeMs(event.createTime);
      if (createdMs == null) continue;
      const key = this.threadTriggerKey(entry);
      if (createdMs <= (this.lastTriggeredCreateTime.get(key) ?? 0)) continue;
      // 防御性上限：话题数量本应远小于该值，超限时丢掉一半旧键，避免长跑进程内存累积。
      if (this.lastTriggeredCreateTime.size >= 5000 && !this.lastTriggeredCreateTime.has(key)) {
        const keys = [...this.lastTriggeredCreateTime.keys()];
        for (const old of keys.slice(0, Math.floor(keys.length / 2))) this.lastTriggeredCreateTime.delete(old);
      }
      this.lastTriggeredCreateTime.set(key, createdMs);
    }
  }

  /**
   * 到达即执行的重活（与加窗前一致）：claim → 姓名/授权/合并转发展开 → 群日志落库。
   * 产出窗口条目；不触发的分支（未授权/未@/空身份）在此完成 claim 收尾并返回 null。
   * 触发类条目的 claim 保留到 flush 触发返回后再 complete/release（状态机不变，时机随批次后移）。
   */
  private async prepareOne(
    accountId: string, event: FeishuNormalizedMessage, skipClaim: boolean, arrivalSeq: number,
  ): Promise<FeishuWindowEntry | null> {
    if (event.senderId == null || event.messageId == null) return null;
    // 媒体消息（图片/文件）无文本时生成标注文本，避免空消息进入链路且群日志内容为空。
    const normalized = this.normalizeText(event);
    const messageId = normalized.messageId!;
    const messageService = this.options.messageService;
    const claimed = skipClaim || messageService == null
      ? true
      : await messageService.claimInboundMessage(accountId, { ...normalized, accountId, messageId });
    if (messageService != null && !claimed) return null;
    let completed = false;
    let entry: FeishuWindowEntry | null = null;
    try {
      if (normalized.chatType === 'p2p') {
        const named = await this.resolveSenderName(normalized, accountId);
        if (this.options.authorizeSender != null && !(await this.options.authorizeSender(accountId, named))) {
          await this.sendUnauthorizedGuide(accountId, named);
        } else if (this.handler.authorizeDirectMessage(accountId, named.senderUnionId ?? named.senderId!, named.text)) {
          const resolvedUserId = await this.options.resolveUserId?.(accountId, named);
          const expanded = await this.expandMergeForwardText(accountId, named);
          entry = {
            kind: 'trigger', accountId, event: expanded,
            senderLabel: this.options.senderLabel?.(expanded) ?? defaultSenderLabel(expanded),
            maoUserId: resolvedUserId ?? undefined, messageId, arrivalSeq,
          };
          return entry;
        }
        completed = true;
        return null;
      }
      if (normalized.chatType !== 'group' || messageService == null) {
        completed = true;
        return null;
      }
      let mentioned = this.isBotMentioned(normalized);
      // 话题消息免 @ 触发：仅当话题会话映射已存在（机器人已在该话题中）时放行。
      // 新话题（无映射）不 @ 不触发——用户开话题不等于让机器人参与；
      // @bot 时 mentioned 已为 true，正常走触发链路，agent handler 创建新话题会话。
      if (!mentioned && normalized.threadId != null && this.options.resolveThreadSession != null) {
        const threadSession = await this.options.resolveThreadSession(accountId, normalized).catch(() => null);
        if (threadSession != null) mentioned = true;
      }
      // 群消息立即按到达顺序落日志（占位文本），慢操作（姓名解析/图片预下载）后置为异步富化。
      // 需要富化的媒体/卡片/合并转发行落 enrich_pending=1：水位线不得越过未富化行，
      // 否则下载或展开期间后续 @ 触发会推进水位线，回填后的内容永远进不了 Agent 会话。
      const needsEnrich = inboundImageKeys(normalized).length > 0
        || inboundFileItems(normalized).length > 0
        || normalized.messageType === 'interactive'
        || normalized.messageType === 'merge_forward';
      const logId = await this.runInChatOrder(accountId, normalized.chatId,
        () => messageService.recordGroupMessage(accountId, { ...normalized, accountId }, mentioned, { enrichPending: needsEnrich }));
      if (!mentioned) {
        this.trackEnrichment(logId, this.enrichGroupMessage(accountId, logId, normalized));
        completed = true;
        return null;
      }
      const mergeForward = normalized.messageType === 'merge_forward';
      try {
        let named = await this.resolveSenderName(normalized, accountId);
        // 未绑定用户不拉子消息。会触发的合并转发必须在 onMessage 之前展开，用户消息用摘录。
        if (!mergeForward) this.trackEnrichment(logId, this.enrichGroupMessage(accountId, logId, named));
        if (this.options.authorizeSender != null && !(await this.options.authorizeSender(accountId, named))) {
          if (mergeForward) this.trackEnrichment(logId, this.enrichGroupMessage(accountId, logId, named, { skipMergeForward: true }));
          await this.sendUnauthorizedGuide(accountId, named);
          completed = true;
          return null;
        }
        if (mergeForward) named = await this.persistExpandedMergeForward(accountId, logId, named);
        // 话题内首条回复触发时主动补拉话题根消息：事件乱序（实测合并转发的 receive 事件可迟到 20s+）
        // 会让根消息在本轮触发时还没入库，buildGroupContext 读不到用户刚转发的内容。
        const root = await this.ensureThreadRootRecorded(accountId, named);
        const resolvedUserId = await this.options.resolveUserId?.(accountId, named);
        entry = {
          // 纯附件：只下载并交给 handler 落库，不拼群上下文、不触发任务（飞书文件与文字分两条消息）。
          // 单文件消息（msg_type=file）与「只带文件、无正文」的多文件 post 走同一分支。
          kind: isInboundAttachmentOnly(named) ? 'file' : 'trigger', accountId, event: named,
          senderLabel: this.options.senderLabel?.(named) ?? defaultSenderLabel(named),
          maoUserId: resolvedUserId ?? undefined, messageId, arrivalSeq, logId,
          rootPending: root?.pending ?? undefined,
        };
        return entry;
      } catch (error) {
        // 授权或后续步骤抛错时，合并转发还没进 enrich 的 finally，必须在这里放行水位线。
        if (mergeForward) {
          try {
            await messageService.markGroupMessageEnriched(logId);
          } catch (markError) {
            console.warn(`飞书群消息富化完成标记失败, logId=${logId}: ${markError instanceof Error ? markError.message : String(markError)}`);
          }
        }
        throw error;
      }
    } finally {
      // 仅「未产出条目」（早返/异常）时在此收尾 claim；触发类条目的收尾随 flush 后移。
      if (entry == null && messageService != null) {
        if (completed) await messageService.completeInboundMessage(accountId, messageId);
        else await messageService.releaseInboundMessage(accountId, messageId);
      }
    }
  }

  /** 窗口 flush 入口：合并批内条目为一次触发，随后逐条 complete/release claim（与单条 finally 语义一致）。 */
  private async flushEntries(batch: FeishuWindowEntry[]): Promise<void> {
    const messageService = this.options.messageService;
    let completed = false;
    try {
      // file 条目一律豁免出窗（单条到达）；此处防御性分流，避免混合批次漏处理。
      for (const entry of batch) {
        if (entry.kind === 'file') await this.triggerFile(entry);
      }
      const triggers = batch.filter((entry) => entry.kind === 'trigger');
      if (triggers.length > 0) await this.triggerMerged(triggers);
      completed = true;
    } finally {
      if (messageService != null) {
        for (const entry of batch) {
          try {
            if (completed) await messageService.completeInboundMessage(entry.accountId, entry.messageId);
            else await messageService.releaseInboundMessage(entry.accountId, entry.messageId);
          } catch (error) {
            console.warn(`飞书入站 claim 收尾失败, messageId=${entry.messageId}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }
  }

  /** 合并触发：批内条目按到达序合并为一个 InboundContext，handler.onMessage ×1。
   *  身份字段（messageId/parentId/rootId/threadId/senderLabel/maoUserId）取首条（同键同发送者本一致）；
   *  正文与 quotedContext 按到达序空行拼接；群上下文以末条 messageId 读一次（各条 prepare 时已落日志）。 */
  private async triggerMerged(entries: FeishuWindowEntry[]): Promise<void> {
    // 记录本批消息创建时间：后续迟到事件（同话题同发送者的更早消息）据此判定是否重复触发。
    this.markTriggeredCreateTimes(entries);
    const first = entries[0];
    const last = entries[entries.length - 1];
    const accountId = first.accountId;
    // 群消息：入口同步占位 chat-order 位置——必须在任何 await（引用解析是真实网络往返）之前，
    // 否则豁免 flush（群 /new）仍可能插队到先到消息的上下文读取之前（R1）。p2p 不占位（不走 chat-order）。
    // 占位后任何路径异常退出由 finally 兜底空跑释放，防整群队列卡死（见 reserveChatOrder）。
    const inChatOrder = first.event.chatType === 'group'
      ? this.reserveChatOrder(accountId, first.event.chatId)
      : null;
    try {
      const text = entries.map((e) => e.event.text).filter((t) => t.trim() !== '').join('\n\n') || first.event.text;
      const quotedParts = await Promise.all(entries.map((e) => this.resolveQuoted(accountId, e.event)));
      const quoted = quotedParts.filter((q): q is string => q != null && q.trim() !== '').join('\n\n');
      const quotedContext = quoted === '' ? undefined : quoted;
      if (first.event.chatType === 'p2p') {
        const context: FeishuInboundContext = {
          ...first.event, accountId, maoUserId: first.maoUserId, text, quotedContext,
        };
        const reply = await this.handler.onMessage(context);
        if (reply?.text) await this.sendReply(accountId, first.event, reply);
        return;
      }
      const messageService = this.options.messageService!;
      // 群 `/new` 指令路径：不调 buildGroupContext（会把水位线推过旧讨论、把旧讨论写进摘要缓存），
      // 切换在占位槽位内完成（与同群上下文读取保序），随后 onMessage 只回复确认。
      if (isGroupNewSessionCommand(first.event)) {
        const context: FeishuInboundContext = {
          ...first.event, accountId, messageId: first.messageId, maoUserId: first.maoUserId,
          text, senderLabel: first.senderLabel, quotedContext,
        };
        await inChatOrder!.run(async () => {
          try {
            const result = await messageService.createGroupSession(accountId, context);
            context.groupSessionSwitch = { sessionId: result.sessionId, created: result.created };
          } catch (error) {
            console.error(`飞书群新建会话失败, accountId=${accountId}, messageId=${first.messageId}`, error);
            context.groupSessionSwitch = null;
          }
        });
        const reply = await this.handler.onMessage(context);
        if (reply?.text) await this.sendReply(accountId, first.event, reply);
        return;
      }
      // 读上下文前先确保话题会话行存在：水位线落库依赖它，否则首个触发写入会被静默丢弃，
      // 同一话题的下一次触发会重复注入本窗口（详见 ensureThreadSession 注释）。
      await this.ensureThreadSessionBeforeContext(accountId, last);
      // 同群内上下文读取排在更早消息的入库之后（chat-order 保序），保证图片等先到消息已可见。
      // 读之前先同步补齐待富化行：后台富化与触发读取存在竞态——用户「先转发记录、马上 @ 机器人」时，
      // buildGroupContext 会在 enrich_pending 行处截断，本轮 prompt 完全拿不到转发摘录，
      // 而用户往往不会有下一轮触发来补（水位线未推进，内容只会原样留在日志行里）。
      // 只补齐到本批末条消息为止：更晚的行属于后续触发，等它会让本批被后到的豁免消息反超。
      // 补拉根行是「最新」pending 行，可能被 pending 快照的 LIMIT 截掉，用 rootPending 精确并入（按 id 去重）。
      const upToLogId = entries.reduce((max, e) => Math.max(max, e.logId ?? 0), 0);
      const rootPending = entries
        .map((entry) => entry.rootPending)
        .filter((row): row is { id: number; messageId: string; msgType: string } => row != null);
      await this.flushPendingEnrichments(accountId, last.event, upToLogId > 0 ? upToLogId : undefined, rootPending);
      const group = await inChatOrder!.run(() =>
        messageService.buildGroupContext(accountId, { ...last.event, accountId, messageId: last.messageId, maoUserId: last.maoUserId }));
      // 记录本批实际注入的行内容：迟到事件据此确认「当前内容确实被 Agent 看过」，内容被展开/回填后不再跳过。
      this.rememberInjectedGroupMessages(group.messages);
      const context: FeishuInboundContext = {
        ...first.event, accountId, messageId: first.messageId, maoUserId: first.maoUserId, text,
        groupContext: group.prompt, senderLabel: first.senderLabel, quotedContext,
      };
      // 钉会话：把上下文读取当时的活跃指针（与工作区同一次读出）钉进 context。
      // onMessage 在 chat-order 之外执行，期间并发发送者的 /new 可能已拨走指针——
      // 先到的消息必须留在它上下文所属的旧会话，不被后拨的指针吸走。
      // 话题消息不钉：话题映射（feishu_thread_session）是确定性的，无指针竞态，handler 的话题分支也会优先路由。
      if (first.event.threadId == null) {
        context.pinnedSessionId = group.conversation.sessionId;
        context.pinnedWorkspace = group.conversation.workspace ?? null;
      }
      const reply = await this.handler.onMessage(context);
      if (reply?.text) await this.sendReply(accountId, first.event, reply);
    } finally {
      // 兜底释放：指令/正常路径已在槽位内 run 时是 no-op；异常早退（含 p2p 之外的意外抛点）防泄漏。
      inChatOrder?.release();
    }
  }

  /**
   * 话题群触发前预创建会话映射：`feishu_thread_session` 行是话题水位线的载体，
   * 原先由 handler.onMessage 创建，晚于本方法的调用方 buildGroupContext，
   * 导致首个触发推进水位线的 UPDATE 命中 0 行（静默失败），下一次触发重复注入。
   * 创建失败不阻断触发：handler 内还会再尝试一次，本次上下文最多按 watermark=0 注入。
   */
  private async ensureThreadSessionBeforeContext(accountId: string, entry: FeishuWindowEntry): Promise<void> {
    if (this.options.ensureThreadSession == null) return;
    const event = entry.event;
    if (event.chatType !== 'group' || event.threadId == null) return;
    try {
      await this.options.ensureThreadSession(accountId, {
        ...event, accountId, messageId: entry.messageId, maoUserId: entry.maoUserId,
      });
    } catch (error) {
      console.warn(`飞书话题会话预创建失败, threadId=${event.threadId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * 话题内触发时补拉话题根消息（根尚未入库才执行）。
   * 飞书事件不保证按创建顺序投递：用户「先转发记录、马上 @ 机器人」时，合并转发卡片的事件
   * 可能比 @ 文本晚 20s+ 到达，首轮触发的群上下文里就完全没有转发内容。
   * root_id 恒指向话题根，按需拉取一次即可补齐本轮上下文；失败/超时不阻断触发
   * （最多保持改动前行为），入库后由 buildGroupContext 正常注入并推进水位线。
   */
  private async ensureThreadRootRecorded(
    accountId: string, event: FeishuNormalizedMessage,
  ): Promise<{ logId: number; pending: { id: number; messageId: string; msgType: string } | null } | null> {
    const messageService = this.options.messageService;
    const fetchDetail = this.options.fetchMessageDetail;
    const rootId = event.rootId;
    const chatId = event.chatId;
    if (messageService == null || fetchDetail == null || rootId == null || rootId === '' || chatId == null) return null;
    if (event.chatType !== 'group' || event.threadId == null || event.threadId === '') return null;
    // 话题内任意触发（含显式引用话题内其他回复）：根没入库就补，首轮上下文才完整；根自身不补。
    if (rootId === event.messageId) return null;
    if (typeof messageService.findGroupLogIdByMessageId !== 'function') return null;
    const key = `${accountId}:${chatId}:${rootId}`;
    // single-flight：同话题并发触发（不同发送者各自窗口）只拉一次，避免重复 API 调用与图片并发写盘。
    const inFlight = this.rootBackfills.get(key);
    if (inFlight != null) return inFlight;
    const raw = this.backfillThreadRoot(accountId, event, rootId, chatId, messageService, fetchDetail);
    // 补拉只是上下文增强：飞书接口挂死不能拖住整轮触发（超时后迟到事件到达仍会兜底）。
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ROOT_BACKFILL_TIMEOUT_MS);
      timer.unref?.();
    });
    const task = Promise.race([raw, timeout]).finally(() => {
      if (timer != null) clearTimeout(timer);
      if (this.rootBackfills.get(key) === task) this.rootBackfills.delete(key);
    });
    this.rootBackfills.set(key, task);
    return task;
  }

  /** 补拉话题根消息的实际执行体：拉详情 → 合并转发展开 → 以非 mention 行入库，返回日志行与待富化快照。 */
  private async backfillThreadRoot(
    accountId: string, event: FeishuNormalizedMessage, rootId: string, chatId: string,
    messageService: FeishuMessageService,
    fetchDetail: NonNullable<FeishuInboundProcessorOptions['fetchMessageDetail']>,
  ): Promise<{ logId: number; pending: { id: number; messageId: string; msgType: string } | null } | null> {
    try {
      const existing = await messageService.findGroupLogIdByMessageId(accountId, chatId, rootId);
      if (existing != null) return { logId: existing, pending: null };
      const detail = await fetchDetail(accountId, rootId);
      if (detail == null) return null;
      // 根消息发送者缺失时无法归属：宁可放弃补拉，也不能把提问者的身份写进根行。
      const senderId = detail.senderId;
      if (senderId == null) return null;
      let senderName: string | undefined;
      try {
        senderName = (await this.options.resolveSenderName?.(accountId, {
          ...event, messageId: rootId, senderId, senderUnionId: null,
          senderType: detail.senderType ?? null, senderName: undefined,
        })) ?? undefined;
      } catch {
        // 发送人姓名解析失败不影响补拉正文。
      }
      let text = detail.text;
      let enrichPending = false;
      if (detail.msgType === 'merge_forward') {
        const excerpt = await this.mergeForwardExcerpt(accountId, event, rootId);
        if (excerpt != null && excerpt.trim() !== '') text = excerpt;
        // 展开失败保留固定英文并标记待富化：本批 triggerMerged 用 rootPending 精确补一次，不受快照 LIMIT 影响。
        else enrichPending = true;
      }
      const logId = await this.runInChatOrder(accountId, chatId, () => messageService.recordGroupMessage(accountId, {
        ...event,
        accountId,
        messageId: rootId,
        parentId: null,
        rootId: null,
        senderId,
        senderUnionId: null,
        senderType: detail.senderType ?? null,
        senderName: senderName ?? senderId,
        rawEvent: undefined,
        messageType: detail.msgType,
        text,
        imageKey: null,
        imageKeys: null,
        fileKey: detail.fileKey ?? null,
        fileName: detail.fileName ?? null,
        mentions: [],
        isBotMentioned: false,
        createTime: detail.createTime ?? null,
      }, false, { enrichPending }));
      return { logId, pending: enrichPending ? { id: logId, messageId: rootId, msgType: detail.msgType } : null };
    } catch (error) {
      console.warn(`补拉话题根消息失败, accountId=${accountId}, chatId=${chatId}, rootId=${rootId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** 群聊纯文件豁免路径：下载并交给 handler 落库，不拼群上下文、不触发任务（与加窗前一致）。 */
  private async triggerFile(entry: FeishuWindowEntry): Promise<void> {
    const quotedContext = await this.resolveQuoted(entry.accountId, entry.event);
    const fileContext: FeishuInboundContext = {
      ...entry.event, accountId: entry.accountId, messageId: entry.messageId,
      maoUserId: entry.maoUserId, senderLabel: entry.senderLabel, quotedContext,
    };
    if (entry.event.chatType === 'group' && entry.event.chatId != null) {
      await this.runInChatOrder(entry.accountId, entry.event.chatId, () => this.handler.onMessage(fileContext));
      return;
    }
    await this.handler.onMessage(fileContext);
  }

  /** 窗口键 = 账号 + 会话 +（群的）话题 + 发送者：只合同一发送者在同一会话（话题）内的连续消息。 */
  private windowKeyOf(entry: FeishuWindowEntry): string {
    const event = entry.event;
    return [entry.accountId, event.chatId ?? '', event.threadId ?? '', event.senderId ?? ''].join(':');
  }

  /** 准入：仅文本类且会触发的消息入窗。豁免：媒体/带图富文本、`---`、p2p 引用切换、群纯文件。 */
  private canJoinEntry(entry: FeishuWindowEntry): boolean {
    if (entry.kind !== 'trigger') return false;
    const event = entry.event;
    if (!JOINABLE_MESSAGE_TYPES.has(event.messageType)) return false;
    // 带内嵌图片的富文本（post）：媒体不跨消息合并，其 imageKeys 随首条字段合并会丢，整体豁免。
    if (inboundImageKeys(event).length > 0) return false;
    // 带内嵌文件的 post（一次发多个文件）：同媒体语义，文件清单不能跨消息合并，整体豁免。
    if (inboundFileItems(event).length > 0) return false;
    // `---` 新建会话（p2p 专属）与 p2p 引用切换：混入批次会让指令/指针切换失效或错位。
    if (isNewSessionCommand(event.text)) return false;
    // 渠道控制命令（/new /stop /tasks /help）：并入批次会让全等匹配失效，命令文本落进 Agent（D9）。
    if (parseChannelCommand(event.text).kind !== 'NONE') return false;
    // 群命令：先冲刷该发送者窗口里的前序文本再单独触发，避免与上下文读取/指针切换/取消错位。
    // 普通群走剥名口径（名单为空时剥名不可靠 → 不豁免，漏触发优先，与群 /new 同口径）；
    // 话题内与 handler 侧同口径——正文剥 @ 名后直判（映射已存在免 @ 放行，裸命令与 @ 命令都生效，R8/D11）。
    if (event.threadId != null && event.threadId !== '') {
      if (parseChannelCommand(stripFeishuMentionNames(event.text ?? '', event.botMentionNames)).kind !== 'NONE') return false;
    } else {
      const groupCommandText = groupCommandTextOf(event);
      if (groupCommandText != null && parseChannelCommand(groupCommandText).kind !== 'NONE') return false;
    }
    if (event.chatType === 'p2p' && event.parentId != null && event.parentId !== '') return false;
    return true;
  }

  private async resolveSenderName(event: FeishuNormalizedMessage, accountId: string): Promise<FeishuNormalizedMessage> {
    if (event.senderName != null && event.senderName.trim() !== '') return event;
    const name = await this.options.resolveSenderName?.(accountId, event);
    return name == null || name.trim() === '' ? event : { ...event, senderName: name };
  }

  /** 解析被引用/回复消息内容；失败降级为无引用（引用内容属任务意图核心，但不阻塞主流程）。 */
  private async resolveQuoted(accountId: string, event: FeishuNormalizedMessage): Promise<string | undefined> {
    if (event.parentId == null || event.parentId === '' || this.options.resolveQuotedMessage == null) return undefined;
    // 话题内回复：parent_id 恒指向话题根（官方行为），非用户主动引用 → 跳过注入。
    // 仅当 parent_id ≠ root_id 时才是显式引用了话题内某条回复。必须带 threadId 条件，
    // 否则非话题群普通引用回复（root_id 通常也等于 parent_id）会被误跳过。
    if (event.threadId != null && event.parentId === event.rootId) return undefined;
    try {
      const quoted = await this.options.resolveQuotedMessage(accountId, event);
      return quoted == null || quoted.trim() === '' ? undefined : quoted;
    } catch (error) {
      console.warn(`解析飞书引用消息失败, messageId=${event.messageId}, parentId=${event.parentId}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /** 群消息后台富化（不阻塞入库与触发时序）：补齐发送人显示名；图片/文件消息入站预下载，
   * 成功则将日志行占位文本升级为携带 @{路径}@ 引用（Agent 免工具直接读取），失败保留懒加载占位符；
   * interactive 卡片事件 content 被飞书降级时，按 messageId 拉详情补真实文本；
   * 未触发的合并转发在此异步展开，回写摘录。触发路径不走这里，避免先清水位线再展开。 */
  private async enrichGroupMessage(
    accountId: string, logId: number, event: FeishuNormalizedMessage, options?: { skipMergeForward?: boolean },
  ): Promise<void> {
    const messageService = this.options.messageService;
    try {
      if (messageService == null || event.chatType !== 'group') return;
      const resolved = await this.resolveSenderName(event, accountId);
      if (resolved?.senderName != null && resolved.senderName.trim() !== '') {
        await messageService.updateGroupMessageSenderName(logId, resolved.senderName);
      }
      await this.prewarmGroupMedia(accountId, logId, event);
      await this.prewarmGroupCardText(accountId, logId, event);
      if (options?.skipMergeForward !== true) await this.prewarmMergeForward(accountId, logId, event);
    } catch (error) {
      console.warn(`飞书群消息后台富化失败, messageId=${event.messageId}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      // 无论富化成败都要放行水位线；失败时保留懒加载占位符，但不能永久卡住后续消息。
      try {
        await messageService?.markGroupMessageEnriched(logId);
      } catch (error) {
        console.warn(`飞书群消息富化完成标记失败, logId=${logId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** 触发前同步补齐范围内待富化行：合并转发行就地展开，其余类型等待已在飞行的后台富化。
   *  只在读取群上下文前调用；查询失败不阻塞触发（维持原有占位行为）。
   *  upToLogId 限定补齐范围（本批末条消息的日志行）：窗口期后到达的行不属于本次触发，
   *  等它的富化会把本次触发挂到后到消息上，破坏「先批后豁免」的顺序。 */
  private async flushPendingEnrichments(
    accountId: string, event: FeishuNormalizedMessage, upToLogId?: number,
    extraRows?: Array<{ id: number; messageId: string; msgType: string }>,
  ): Promise<void> {
    const messageService = this.options.messageService;
    if (messageService == null || event.chatType !== 'group' || event.chatId == null || event.chatId === '') return;
    let pending: Array<{ id: number; messageId: string; msgType: string }>;
    try {
      pending = await messageService.listPendingGroupMessages(accountId, event.chatId, event.threadId ?? null, PENDING_FLUSH_LIMIT);
    } catch (error) {
      console.warn(`查询飞书待富化群消息失败, chatId=${event.chatId}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const rows = upToLogId == null ? pending : pending.filter((row) => row.id <= upToLogId);
    // 补拉根行按 id 精确并入：SQL 先 LIMIT 后过滤，根行是最新插入的 pending 行，可能不在快照里。
    const merged = new Map<number, { id: number; messageId: string; msgType: string }>();
    for (const row of [...rows, ...(extraRows ?? [])]) merged.set(row.id, row);
    for (const row of merged.values()) {
      await this.flushPendingRow(accountId, event, row);
    }
  }

  /** 记录本批实际注入群上下文的日志行内容（有界）：迟到判定据此确认「当前内容确实被 Agent 看过」。 */
  private rememberInjectedGroupMessages(messages: Array<{ id?: number | null; content?: string | null }>): void {
    for (const message of messages) {
      if (message.id == null) continue;
      if (this.injectedContentById.size >= 2000 && !this.injectedContentById.has(Number(message.id))) {
        const keys = [...this.injectedContentById.keys()];
        for (const old of keys.slice(0, Math.floor(keys.length / 2))) this.injectedContentById.delete(old);
      }
      this.injectedContentById.set(Number(message.id), message.content ?? '');
    }
  }

  private async flushPendingRow(accountId: string, event: FeishuNormalizedMessage, row: { id: number; messageId: string; msgType: string }): Promise<void> {
    const messageService = this.options.messageService;
    // 后台富化正在跑（并发入站的常态）：等它完成即可，不重复调展开/下载接口，
    // 也不能提前清 enrich_pending——水位线先越过该行后，后台回填的内容反而永远进不了上下文。
    const inFlight = this.enrichments.get(row.id);
    if (inFlight != null) {
      await inFlight;
      return;
    }
    // 只有合并转发行能仅凭 messageId 重建富化输入；图片/文件/卡片的富化输入（imageKey/fileKey/事件
    // content）不在日志行里，无在飞行任务时维持占位，由 Agent 经 feishu_download_file 懒加载兜底。
    if (row.msgType !== 'merge_forward') return;
    try {
      const excerpt = await this.mergeForwardExcerpt(accountId, event, row.messageId);
      if (excerpt != null && excerpt.trim() !== '') {
        await messageService?.updateGroupMessageContent(row.id, excerpt);
      }
    } catch (error) {
      console.warn(`触发前展开飞书合并转发失败, messageId=${row.messageId}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      // 与后台富化一致：无论成败都放行水位线，失败时保留占位文本，不永久卡住后续消息。
      try {
        await messageService?.markGroupMessageEnriched(row.id);
      } catch (error) {
        console.warn(`飞书群消息富化完成标记失败, logId=${row.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** 群图片/文件预下载：成功回填日志行为本地路径引用；失败保留 msg 占位符走 feishu_download_file 懒加载兜底。
   *  图片与文件必须合并为一次写入：post 富文本两者可并存，分开写会互相覆盖（正文、已回填的引用与失败占位丢失）。
   *  独立图片/文件消息整体替换为保存占位；post 保留正文与各文件 msg 占位，路径追加在文末。 */
  private async prewarmGroupMedia(accountId: string, logId: number, event: FeishuNormalizedMessage): Promise<void> {
    const imageKeys = inboundImageKeys(event);
    const fileItems = inboundFileItems(event);
    if (imageKeys.length === 0 && fileItems.length === 0) return;
    const refs: string[] = [];
    for (let index = 0; index < imageKeys.length; index++) {
      try {
        const path = await this.options.downloadGroupImage?.(accountId, event, imageKeys[index], index);
        if (path != null && path !== '') refs.push(`@{${path}}@`);
      } catch (error) {
        console.warn(`飞书群图片预下载失败, messageId=${event.messageId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (let index = 0; index < fileItems.length; index++) {
      try {
        const path = await this.options.downloadGroupFile?.(accountId, event, fileItems[index], index);
        if (path != null && path !== '') refs.push(`@{${path}}@`);
      } catch (error) {
        console.warn(`飞书群文件预下载失败, messageId=${event.messageId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (refs.length === 0) return;
    const content = event.messageType === 'image'
      ? `[图片已保存: ${refs.join(' ')}]`
      : event.messageType === 'file'
        ? `[文件已保存: ${refs.join(' ')}]`
        : `${event.text}\n${refs.join('\n')}`;
    await this.options.messageService?.updateGroupMessageContent(logId, content);
  }

  /** 展开一条合并转发并返回摘录；未配置展开函数、调用失败或结果为空时返回 null（调用方保留固定英文）。 */
  private async mergeForwardExcerpt(accountId: string, event: FeishuNormalizedMessage, messageId: string): Promise<string | null> {
    if (this.options.expandMergeForward == null) return null;
    try {
      const workspace = this.options.resolveMergeWorkspace != null
        ? await this.options.resolveMergeWorkspace(accountId, event)
        : null;
      return await this.options.expandMergeForward(accountId, messageId, workspace);
    } catch (error) {
      console.warn(`展开飞书合并转发失败, messageId=${messageId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** 合并转发替换正文。失败、空结果或未配置展开函数时保持原文本。 */
  private async expandMergeForwardText(accountId: string, event: FeishuNormalizedMessage): Promise<FeishuNormalizedMessage> {
    if (event.messageType !== 'merge_forward' || event.messageId == null) return event;
    const excerpt = await this.mergeForwardExcerpt(accountId, event, event.messageId);
    if (excerpt == null || excerpt.trim() === '') return event;
    return { ...event, text: excerpt };
  }

  /** 会触发的群合并转发：展开后回写日志并放行水位线，返回带摘录的事件。失败也要清 enrich_pending。 */
  private async persistExpandedMergeForward(
    accountId: string, logId: number, event: FeishuNormalizedMessage,
  ): Promise<FeishuNormalizedMessage> {
    const messageService = this.options.messageService;
    let next = event;
    try {
      if (event.senderName != null && event.senderName.trim() !== '') {
        await messageService?.updateGroupMessageSenderName(logId, event.senderName);
      }
    } catch (error) {
      console.warn(`回填飞书发送人姓名失败, messageId=${event.messageId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      next = await this.expandMergeForwardText(accountId, event);
      if (next.text !== event.text) await messageService?.updateGroupMessageContent(logId, next.text);
    } catch (error) {
      console.warn(`展开飞书合并转发失败, messageId=${event.messageId}: ${error instanceof Error ? error.message : String(error)}`);
      next = event;
    } finally {
      try {
        await messageService?.markGroupMessageEnriched(logId);
      } catch (error) {
        console.warn(`飞书群消息富化完成标记失败, logId=${logId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return next;
  }

  /** 未触发的群合并转发：异步展开成功则回写摘录。水位线由 enrichGroupMessage 的 finally 放行。 */
  private async prewarmMergeForward(accountId: string, logId: number, event: FeishuNormalizedMessage): Promise<void> {
    if (event.messageType !== 'merge_forward') return;
    const expanded = await this.expandMergeForwardText(accountId, event);
    if (expanded.text === event.text) return;
    await this.options.messageService?.updateGroupMessageContent(logId, expanded.text);
  }

  /** interactive 卡片预升级：事件 content 被飞书降级为占位时，按 messageId 拉详情补真实文本。
   *  失败或仍无有效文本则保留已入库占位（[卡片消息]），不阻塞主流程。 */
  private async prewarmGroupCardText(accountId: string, logId: number, event: FeishuNormalizedMessage): Promise<void> {
    if (event.messageType !== 'interactive' || this.options.resolveMessageText == null || event.messageId == null) return;
    const current = (event.text ?? '').trim();
    // 事件自带真实卡片文本时无需回拉。
    if (current !== '' && current !== '[卡片消息]' && current !== FEISHU_CARD_UPGRADE_FALLBACK) return;
    try {
      const text = await this.options.resolveMessageText(accountId, event.messageId);
      const upgraded = (text ?? '').trim();
      if (upgraded === '' || upgraded === FEISHU_CARD_UPGRADE_FALLBACK) return;
      await this.options.messageService?.updateGroupMessageContent(logId, upgraded);
    } catch (error) {
      console.warn(`飞书卡片文本预升级失败, messageId=${event.messageId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private normalizeText(event: FeishuNormalizedMessage): FeishuNormalizedMessage {
    const rawText = event.text?.trim() ?? '';
    // 飞书卡片降级文案无信息量：视为空文本走占位/详情升级，避免落入群日志污染上下文。
    if (rawText !== '' && rawText !== FEISHU_CARD_UPGRADE_FALLBACK) return event;
    // 纯文本消息保持原样（空文本不应伪造占位符）；非文本消息统一生成占位/可读文本
    // （复用引用预取的映射，含 post 富文本、语音、视频、卡片等），占位符携带消息 ID，
    // 供 Agent 通过 feishu_download_file 按需下载。
    if (event.messageType === 'text') return event;
    const content: Record<string, unknown> = (event.content ?? {}) as Record<string, unknown>;
    // 归一化事件已提取的 file_name 优先于原始 content（测试与部分消息体可能缺失）。
    const payload = event.fileName != null && content.file_name == null ? { ...content, file_name: event.fileName } : content;
    let placeholder = describeMessageText(
      event.messageType,
      payload,
      event.messageId ?? '未知',
    ).trim();
    if (placeholder === '') placeholder = `[${event.messageType} msg=${event.messageId ?? '未知'}]`;
    return { ...event, text: placeholder };
  }

  private async sendUnauthorizedGuide(accountId: string, event: FeishuNormalizedMessage): Promise<void> {
    await this.options.onUnauthorized?.(accountId, event);
    let sentCard = false;
    try {
      sentCard = await this.options.sendUnauthorizedCard?.(accountId, event) ?? false;
    } catch (error) {
      console.warn(`飞书绑定卡片发送失败，使用文本回退: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!sentCard) await this.sendUnauthorized(accountId, event);
  }

  private async sendUnauthorized(accountId: string, event: FeishuNormalizedMessage): Promise<void> {
    const text = await this.options.unauthorizedText?.(accountId, event) ?? defaultUnauthorizedText(event);
    await this.sendReply(accountId, event, { text });
  }

  private async sendReply(accountId: string, event: FeishuNormalizedMessage, reply: FeishuReply): Promise<void> {
    await this.options.sendReply?.(accountId, event, reply.text ?? '');
  }

  private isBotMentioned(event: FeishuNormalizedMessage): boolean {
    return this.options.isBotMentioned?.(event) ?? event.isBotMentioned;
  }
}

function defaultSenderLabel(event: FeishuNormalizedMessage): string {
  if (event.senderName != null && event.senderName.trim() !== '') return event.senderName;
  if (isBotSender(event)) return botSenderLabel(event.senderId);
  const raw = event.rawEvent as Record<string, any>;
  return raw?.event?.sender?.sender_id?.name ?? raw?.event?.sender?.name ?? event.senderId ?? '未知用户';
}

function defaultUnauthorizedText(event: FeishuNormalizedMessage): string {
  return event.chatType === 'group'
    ? '请先完成飞书账号绑定，获得群内使用权限后再试。'
    : '请先完成飞书账号绑定后再试。';
}
